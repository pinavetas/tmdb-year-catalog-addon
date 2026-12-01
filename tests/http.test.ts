import test from 'node:test';
import assert from 'node:assert/strict';
import { app } from '../src/app.js';
import type { Manifest } from '../src/types/stremio.js';

test('HTTP GET /manifest.json returns 200 with CORS and valid JSON', async () => {
  const res = await app.request('/manifest.json');

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type')?.includes('application/json'), true);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');

  const json = (await res.json()) as Manifest;
  assert.equal(json.id, 'community.tmdb-year-catalog');
  // 1 película + 1 serie + 2 de búsqueda
  assert.equal(json.catalogs.length, 4);
});

test('HTTP GET /manifest.json builds an absolute PNG logo URL from the forwarded host', async () => {
  const res = await app.request('/manifest.json', {
    headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'addon.example.com' }
  });
  const json = (await res.json()) as Manifest;
  assert.equal(json.logo, 'https://addon.example.com/assets/logo-v1.png');
});

test('HTTP OPTIONS preflight is answered with CORS headers', async () => {
  const res = await app.request('/manifest.json', {
    method: 'OPTIONS',
    headers: { Origin: 'https://web.stremio.com', 'Access-Control-Request-Method': 'GET' }
  });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
});

test('HTTP GET /logo.png serves a 256x256 PNG', async () => {
  const res = await app.request('/logo.png');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  const buf = Buffer.from(await res.arrayBuffer());
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(buf.readUInt32BE(16), 256);
  assert.equal(buf.readUInt32BE(20), 256);
});

test('HTTP GET / redirects to /configure', async () => {
  const res = await app.request('/');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/configure');
});

test('HTTP GET /health returns ok', async () => {
  const res = await app.request('/health');
  assert.equal(res.status, 200);
  const json = (await res.json()) as { status: string };
  assert.equal(json.status, 'ok');
});

test('HTTP unknown routes return JSON 404 with CORS', async () => {
  const res = await app.request('/does/not/exist');
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
});

test('HTTP: /stats.json is hidden (404) without a valid STATS_KEY', async () => {
  const previous = process.env.STATS_KEY;
  process.env.STATS_KEY = 'a-long-enough-stats-key-123';
  try {
    assert.equal((await app.request('/stats.json')).status, 404);
    assert.equal((await app.request('/stats.json?key=wrong-key-of-same-length!!')).status, 404);
    // Valid key but no database configured in tests
    const ok = await app.request('/stats.json?key=a-long-enough-stats-key-123');
    assert.equal(ok.status, 404);
    assert.match(await ok.text(), /not configured/);
  } finally {
    if (previous === undefined) delete process.env.STATS_KEY;
    else process.env.STATS_KEY = previous;
  }
});

test('versioned logo is immutable and identical to the existing URL', async () => {
  const logo = await app.request('/assets/logo-v1.png');
  const legacy = await app.request('/logo.png');
  assert.equal(logo.status, 200);
  assert.match(logo.headers.get('cache-control') || '', /max-age=31536000, immutable/);
  assert.deepEqual(await logo.arrayBuffer(), await legacy.arrayBuffer());
});
