import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { TmdbClient, TmdbError } from '../src/services/tmdbClient.js';
import { cacheService, type CatalogBlock } from '../src/services/cacheService.js';
import { installFakeTmdb, type FakeTmdb } from './helpers.js';

let fake: FakeTmdb | undefined;

beforeEach(() => cacheService.clearAll());
afterEach(() => {
  fake?.restore();
  fake = undefined;
});

function discoverPages(calls: URL[], suffix: string): number[] {
  return calls
    .filter((u) => u.pathname.endsWith(suffix))
    .map((u) => Number(u.searchParams.get('page')))
    .sort((a, b) => a - b);
}

test('weekly trends end when TMDB keeps returning the first page', async () => {
  fake = installFakeTmdb({ totalResults: 200, ignoreTrendingPage: true });
  const client = new TmdbClient('fakekey1234567890');
  const first = await client.getCatalog('movie', { skip: 0, trending: true });
  assert.equal(first.length, 20);
  assert.deepEqual(await client.getCatalog('movie', { skip: first.length, trending: true }), []);
});

test('TmdbClient (mock): returns a 100-item block from 5 TMDB pages with IMDb IDs', async () => {
  fake = installFakeTmdb({ totalResults: 300 });
  const client = new TmdbClient('fakekey1234567890');

  const metas = await client.getCatalog('movie', { skip: 0 });
  assert.equal(metas.length, 100);
  assert.equal(metas[0].id, 'tt0000001');
  assert.equal(metas[0].type, 'movie');
  assert.equal(metas[0].releaseInfo, '2024 · TMDB 8.1');
  assert.equal(metas[0].imdbRating, undefined);
  assert.equal(metas[0].description, 'Overview of movie 1');
  assert.equal(metas[0].poster, 'https://image.tmdb.org/t/p/w500/p.jpg');
  assert.deepEqual(discoverPages(fake.calls, '/discover/movie'), [1, 2, 3, 4, 5]);
});

test('TmdbClient (mock): skip maps to the next block and tolerates dropped items', async () => {
  fake = installFakeTmdb({ totalResults: 300, withoutImdb: new Set([2, 5, 9]) });
  const client = new TmdbClient('fakekey1234567890');

  const first = await client.getCatalog('movie', { skip: 0 });
  assert.equal(first.length, 97);
  fake.calls.length = 0;
  const metas = await client.getCatalog('movie', { skip: first.length });
  assert.equal(metas[0].id, 'tt0000101');
  assert.deepEqual(discoverPages(fake.calls, '/discover/movie'), [6, 7, 8, 9, 10]);
});

test('TmdbClient (mock): a sparse block advances by visible titles even on a cold cache', async () => {
  fake = installFakeTmdb({ totalResults: 140, withoutImdb: new Set(Array.from({ length: 60 }, (_, i) => i + 1)) });
  const client = new TmdbClient('fakekey1234567890');
  const first = await client.getCatalog('movie', { skip: 0 });
  assert.equal(first.length, 40);

  cacheService.clearAll();
  const second = await client.getCatalog('movie', { skip: first.length });
  assert.equal(second.length, 40);
  assert.equal(second[0].id, 'tt0000101');
  assert.deepEqual(await client.getCatalog('movie', { skip: first.length + second.length }), []);
});

test('TmdbClient (mock): an empty filtered block does not hide later titles', async () => {
  fake = installFakeTmdb({ totalResults: 120, withoutImdb: new Set(Array.from({ length: 100 }, (_, i) => i + 1)) });
  const client = new TmdbClient('fakekey1234567890');
  const first = await client.getCatalog('movie', { skip: 0 });
  assert.equal(first.length, 20);
  assert.equal(first[0].id, 'tt0000101');
});
test('TmdbClient (mock): stops at the last TMDB page', async () => {
  fake = installFakeTmdb({ totalResults: 30 });
  const client = new TmdbClient('fakekey1234567890');

  const metas = await client.getCatalog('series', { skip: 0 });
  assert.equal(metas.length, 30);
  assert.equal(metas[0].type, 'series');
  assert.equal(metas[0].poster, undefined);
  assert.deepEqual(discoverPages(fake.calls, '/discover/tv'), [1, 2]);
});

test('TmdbClient (mock): drops items without IMDb ID', async () => {
  fake = installFakeTmdb({ totalResults: 20, withoutImdb: new Set([2, 5]) });
  const client = new TmdbClient('fakekey1234567890');

  const metas = await client.getCatalog('movie', { skip: 0 });
  assert.equal(metas.length, 18);
  assert.ok(metas.every((m) => /^tt\d+$/.test(m.id)));
});

test('Workers paginate by visible titles across isolates without exceeding the request budget', async () => {
  fake = installFakeTmdb({ totalResults: 180, withoutImdb: new Set([2, 5]) });
  const blocks = new Map<string, CatalogBlock>();
  const createClient = () => new TmdbClient('fakekey1234567890', {
    read: async (key) => blocks.get(key),
    write: async (key, block) => { blocks.set(key, block); }
  });
  let skip = 0;
  for (const [firstId, count] of [['tt0000001', 18], ['tt0000021', 20], ['tt0000041', 20], ['tt0000061', 20]] as const) {
    cacheService.clearAll();
    fake.calls.length = 0;
    const result = await createClient().getCatalogResult('movie', { skip });
    assert.equal(result.complete, true);
    assert.equal(result.metas.length, count);
    assert.equal(result.metas[0].id, firstId);
    assert.ok(fake.calls.length <= 21);
    skip += count;
  }
});

test('Workers stop at the request budget and keep completed pages for a retry', async () => {
  fake = installFakeTmdb({ totalResults: 65, withoutImdb: new Set(Array.from({ length: 60 }, (_, i) => i + 1)) });
  const blocks = new Map<string, CatalogBlock>();
  const createClient = () => new TmdbClient('fakekey1234567890', {
    read: async (key) => blocks.get(key),
    write: async (key, block) => { blocks.set(key, block); }
  });
  await assert.rejects(createClient().getCatalogResult('movie', { skip: 0 }), /Workers subrequest budget exhausted/);
  assert.equal(blocks.size, 2);
  assert.ok(fake.calls.length <= 48);

  cacheService.clearAll();
  const result = await createClient().getCatalogResult('movie', { skip: 0 });
  assert.equal(result.complete, true);
  assert.equal(result.metas.length, 5);
  assert.equal(result.metas[0].id, 'tt0000061');
});

test('TmdbClient (mock): builds discover params (countries OR, rating, year capped at today)', async () => {
  fake = installFakeTmdb({ totalResults: 5 });
  const client = new TmdbClient('fakekey1234567890');
  const year = new Date().getFullYear();

  await client.getCatalog('movie', { skip: 0, countries: ['SE', 'NO'], voteAverageGte: 7.5, year }, { minVotesMovie: 321 });
  const url = fake.calls.find((u) => u.pathname.endsWith('/discover/movie'))!;
  assert.equal(url.searchParams.get('with_origin_country'), 'SE|NO');
  assert.equal(url.searchParams.get('vote_average.gte'), '7.5');
  assert.equal(url.searchParams.get('vote_count.gte'), '321');
  assert.equal(url.searchParams.get('sort_by'), 'vote_average.desc');
  assert.equal(url.searchParams.get('primary_release_date.gte'), `${year}-01-01`);
  const lte = url.searchParams.get('primary_release_date.lte')!;
  assert.ok(lte <= new Date().toISOString().slice(0, 10), 'no debe incluir estrenos futuros');
  assert.equal(url.searchParams.get('api_key'), 'fakekey1234567890');
});

test('TmdbClient (mock): series use first_air_date filters', async () => {
  fake = installFakeTmdb({ totalResults: 5 });
  const client = new TmdbClient('fakekey1234567890');

  await client.getCatalog('series', { skip: 0, yearGte: 1990, yearLte: 1999 });
  const url = fake.calls.find((u) => u.pathname.endsWith('/discover/tv'))!;
  assert.equal(url.searchParams.get('first_air_date.gte'), '1990-01-01');
  assert.equal(url.searchParams.get('first_air_date.lte'), '1999-12-31');
});

test('TmdbClient (mock): uses /search with title and year', async () => {
  fake = installFakeTmdb({ totalResults: 3 });
  const client = new TmdbClient('fakekey1234567890');

  await client.getCatalog('movie', { skip: 0, searchTitle: 'fast & furious', year: 2009 });
  const url = fake.calls.find((u) => u.pathname.endsWith('/search/movie'))!;
  assert.equal(url.searchParams.get('query'), 'fast & furious');
  assert.equal(url.searchParams.get('primary_release_year'), '2009');
});

test('TmdbClient (mock): v4 read access tokens are sent as Bearer header', async () => {
  const original = globalThis.fetch;
  let auth: string | null = null;
  let apiKeyParam: string | null = 'unset';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.includes('/discover/')) {
      auth = new Headers(init?.headers).get('authorization');
      apiKeyParam = url.searchParams.get('api_key');
    }
    return Response.json({ page: 1, results: [], total_pages: 0, total_results: 0 });
  }) as typeof fetch;
  try {
    const client = new TmdbClient('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.signature');
    await client.getCatalog('movie', { skip: 0 });
    assert.equal(auth, 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.signature');
    assert.equal(apiKeyParam, null);
  } finally {
    globalThis.fetch = original;
  }
});

test('TmdbClient (mock): caches complete results and does not refetch', async () => {
  fake = installFakeTmdb({ totalResults: 10 });
  const client = new TmdbClient('fakekey1234567890');

  await client.getCatalog('movie', { skip: 0, year: 2020 });
  const callsAfterFirst = fake.calls.length;
  await client.getCatalog('movie', { skip: 0, year: 2020 });
  assert.equal(fake.calls.length, callsAfterFirst, 'la segunda petición idéntica debe salir de caché');
});

test('TmdbClient (mock): incomplete results (external_ids errors) are not cached', async () => {
  fake = installFakeTmdb({ totalResults: 10, failingExternalIds: new Set([3]) });
  const client = new TmdbClient('fakekey1234567890');

  const result = await client.getCatalogResult('movie', { skip: 0 });
  assert.equal(result.complete, false);
  assert.equal(result.metas.length, 9);
  assert.equal(cacheService.getStats().catalogSize, 0);
});

test('TmdbClient (mock): TMDB errors throw TmdbError and are not cached', async () => {
  fake = installFakeTmdb({ listStatus: 401 });
  const client = new TmdbClient('fakekey1234567890');

  await assert.rejects(() => client.getCatalog('movie', { skip: 0 }), TmdbError);
  assert.equal(cacheService.getStats().catalogSize, 0);
});

test('TmdbClient (mock): missing API key throws', async () => {
  const client = new TmdbClient('');
  await assert.rejects(() => client.getCatalog('movie', { skip: 0 }), TmdbError);
});

test('TmdbClient (mock): maps TMDB genres and uses RPDB posters when configured', async () => {
  fake = installFakeTmdb({ totalResults: 20 });
  const client = new TmdbClient('fakekey1234567890');

  const metas = await client.getCatalog('movie', { skip: 0 }, {
    rpdbKey: 't0-free-rpdb',
    language: 'es'
  });

  assert.equal(metas.length, 20);
  const first = metas[0];
  assert.equal(first.poster, 'https://api.ratingposterdb.com/t0-free-rpdb/imdb/poster-default/tt0000001.jpg?fallback=true');
  assert.deepEqual(first.genres, ['Acción', 'Ciencia Ficción']);
});

test('TmdbClient (mock): genre searches use /discover with with_genres per media type', async () => {
  fake = installFakeTmdb({ totalResults: 5 });
  const client = new TmdbClient('fakekey1234567890');

  await client.getCatalog('movie', { skip: 0, genres: ['scifi', 'action'], genreText: 'sci-fi action', voteAverageGte: 7.5 });
  const movieUrl = fake.calls.find((u) => u.pathname.endsWith('/discover/movie'))!;
  assert.equal(movieUrl.searchParams.get('with_genres'), '878,28');
  assert.equal(movieUrl.searchParams.get('vote_average.gte'), '7.5');

  await client.getCatalog('series', { skip: 0, genres: ['action', 'adventure'], genreText: 'action adventure' });
  const tvUrl = fake.calls.find((u) => u.pathname.endsWith('/discover/tv'))!;
  assert.equal(tvUrl.searchParams.get('with_genres'), '10759');
});

test('TmdbClient (mock): genres missing for a media type fall back to a title search', async () => {
  fake = installFakeTmdb({ totalResults: 5 });
  const client = new TmdbClient('fakekey1234567890');

  await client.getCatalog('series', { skip: 0, genres: ['horror'], genreText: 'horror' });
  assert.equal(fake.calls.some((u) => u.pathname.endsWith('/discover/tv')), false);
  const searchUrl = fake.calls.find((u) => u.pathname.endsWith('/search/tv'))!;
  assert.equal(searchUrl.searchParams.get('query'), 'horror');
});

test('concurrent lookups with the same credential share one TMDB request', async () => {
  fake = installFakeTmdb({ totalResults: 1 });
  const client = new TmdbClient('test-key');
  const ids = await Promise.all([client.getImdbId('movie', 1), client.getImdbId('movie', 1)]);
  assert.deepEqual(ids, ['tt0000001', 'tt0000001']);
  assert.equal(fake.calls.length, 1);
});

test('simultaneous catalog requests share a block and apply their own visible offsets', async () => {
  fake = installFakeTmdb({ totalResults: 100, withoutImdb: new Set([1]) });
  const client = new TmdbClient('test-key');
  const [first, next] = await Promise.all([
    client.getCatalog('movie', { skip: 0 }),
    client.getCatalog('movie', { skip: 2 })
  ]);
  assert.equal(first.length, 99);
  assert.equal(next[0].id, 'tt0000004');
  assert.deepEqual(next, first.slice(2));
  assert.equal(fake.calls.length, 105);
});

test('a concurrent request with a rejected credential cannot borrow a pending catalog', async (t) => {
  fake = installFakeTmdb({ totalResults: 1 });
  const upstream = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (new URL(url).searchParams.get('api_key') === 'rejected-key') return new Response(null, { status: 401 });
    return upstream(url, init);
  });
  const client = new TmdbClient('test-key');
  const [valid, rejected] = await Promise.allSettled([
    client.getCatalog('movie', { skip: 0 }),
    client.getCatalog('movie', { skip: 0 }, { tmdbApiKey: 'rejected-key' })
  ]);
  assert.equal(valid.status, 'fulfilled');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.reason.status, 401);
});

test('overlapping catalogs reuse a confirmed missing IMDb ID and retry a failed lookup', async () => {
  const failingExternalIds = new Set([2]);
  fake = installFakeTmdb({ totalResults: 3, withoutImdb: new Set([1]), failingExternalIds });
  const client = new TmdbClient('test-key');
  const first = await client.getCatalogResult('movie', { skip: 0, year: 2023 });
  assert.equal(first.complete, false);
  assert.deepEqual(first.metas.map((item) => item.id), ['tt0000003']);

  failingExternalIds.clear();
  fake.calls.length = 0;
  const second = await client.getCatalogResult('movie', { skip: 0, year: 2024 });
  assert.equal(second.complete, true);
  assert.deepEqual(second.metas.map((item) => item.id), ['tt0000002', 'tt0000003']);
  assert.deepEqual(fake.calls.filter((url) => url.pathname.endsWith('/external_ids')).map((url) => url.pathname),
    ['/3/movie/2/external_ids']);
});

test('a cold instance reads public IDs in one batch and writes only newly resolved pairs', async (t) => {
  fake = installFakeTmdb({ totalResults: 4, withoutImdb: new Set([4]) });
  const upstream = globalThis.fetch;
  const batches: unknown[][] = [];
  const originalUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://test@ep-test.example.test/neondb';
  t.after(() => {
    if (originalUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalUrl;
  });
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    if (!String(input).endsWith('/sql')) return upstream(input, init);
    const body = JSON.parse(String(init?.body));
    batches.push(body.params);
    return Response.json({ fields: [{ name: 'tmdb_id' }, { name: 'imdb_id' }],
      rows: body.query.includes('SELECT tmdb_id') ? [['1', 'tt0000001'], ['2', 'tt0000002']] : [] });
  });
  const { metas, complete } = await new TmdbClient('private-key').getCatalogResult('movie', { skip: 0 });
  assert.equal(complete, true);
  assert.deepEqual(metas.map(m => m.id), ['tt0000001', 'tt0000002', 'tt0000003']);
  assert.deepEqual(batches, [['movie', '[1,2,3,4]'], ['movie', '[{"tmdb_id":3,"imdb_id":"tt0000003"}]']]);
  assert.equal(fake.calls.filter(url => url.pathname.endsWith('/external_ids')).length, 2);
});

test('database outages fall back to TMDB without retrying Neon on every catalog', async (t) => {
  const saved = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://test@ep-test.example.test/neondb';
  t.after(() => {
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  });
  fake = installFakeTmdb({ totalResults: 2 });
  const upstream = globalThis.fetch;
  let databaseCalls = 0;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    if (!String(input).endsWith('/sql')) return upstream(input, init);
    databaseCalls++;
    throw new Error('test outage');
  });
  const client = new TmdbClient('test-key');
  for (const type of ['movie', 'series'] as const) {
    const page = await client.getCatalogResult(type, { skip: 0 });
    assert.equal(page.complete, true);
    assert.deepEqual(page.metas.map(m => m.id), ['tt0000001', 'tt0000002']);
  }
  assert.equal(databaseCalls, 1);
});
