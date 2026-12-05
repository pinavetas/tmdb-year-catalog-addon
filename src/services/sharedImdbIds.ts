import { neonQuery } from '../kit/usage.js';
import { cacheService } from './cacheService.js';

type MediaType = 'movie' | 'series';
type Mapping = { tmdb_id: number; imdb_id: string };

export class SharedImdbIds {
  private retryAfter = 0;

  constructor(private readonly databaseUrl = process.env.DATABASE_URL) {}

  private async query(sql: string, params: unknown[]) {
    if (!this.databaseUrl || Date.now() < this.retryAfter) return [];
    try {
      return await neonQuery(this.databaseUrl, sql, params, 1500);
    } catch {
      this.retryAfter = Date.now() + 60_000;
      console.warn('[IMDb cache] Database unavailable, using local cache for one minute');
      return [];
    }
  }

  async loadMissing(type: MediaType, ids: number[]): Promise<number[]> {
    if (!this.databaseUrl || Date.now() < this.retryAfter) return [];
    const missing = ids.filter(id => cacheService.getImdbId(type, id) === undefined);
    if (!missing.length) return [];
    const rows = await this.query(
      `SELECT tmdb_id, imdb_id FROM tmdb_imdb_cache WHERE media_type = $1
       AND tmdb_id IN (SELECT value::int FROM jsonb_array_elements_text($2::jsonb))
       AND refreshed_at > now() - interval '7 days'`, [type, JSON.stringify(missing)]);
    for (const row of rows) cacheService.setImdbId(type, Number(row.tmdb_id), row.imdb_id);
    return missing.filter(id => cacheService.getImdbId(type, id) === undefined);
  }

  async saveResolved(type: MediaType, ids: number[]): Promise<void> {
    const mappings: Mapping[] = [];
    for (const id of ids) {
      const imdb = cacheService.getImdbId(type, id);
      if (imdb) mappings.push({ tmdb_id: id, imdb_id: imdb });
    }
    if (!mappings.length) return;
    await this.query(
      `INSERT INTO tmdb_imdb_cache (media_type, tmdb_id, imdb_id)
       SELECT $1, tmdb_id, imdb_id FROM jsonb_to_recordset($2::jsonb) AS m(tmdb_id int, imdb_id text)
       ORDER BY tmdb_id ON CONFLICT (media_type, tmdb_id) DO UPDATE
       SET imdb_id = excluded.imdb_id, refreshed_at = now()
       WHERE tmdb_imdb_cache.refreshed_at <= now() - interval '7 days'`, [type, JSON.stringify(mappings)]);
  }
}
