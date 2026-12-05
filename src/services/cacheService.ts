import { LRUCache } from 'lru-cache';
import { CONFIG } from '../config.js';
import type { MetaPreview } from '../types/stremio.js';

export interface CatalogBlock {
  metas: MetaPreview[];
  hasMore: boolean;
}

export class CacheService {
  // In-memory cache for blocks of upstream catalog pages
  private catalogCache = new LRUCache<string, CatalogBlock>({
    max: 1000,
    ttl: CONFIG.CACHE_TTL_CATALOG_MS,
    allowStale: false,
    updateAgeOnGet: false
  });

  // Mapping cache: TMDB -> IMDb ID ('movie:1234' -> 'tt1234567')
  private idMappingCache = new LRUCache<string, string>({
    max: 50000,
    ttl: CONFIG.CACHE_TTL_IDS_MS,
    allowStale: false,
    updateAgeOnGet: true
  });

  private missingIdCache = new LRUCache<string, false>({
    max: 5000,
    ttl: 30 * 60 * 1000
  });

  // Catalog methods
  getCatalog(key: string): CatalogBlock | undefined {
    return this.catalogCache.get(key);
  }

  setCatalog(key: string, data: CatalogBlock): void {
    this.catalogCache.set(key, data);
  }

  // False means TMDB confirmed the title has no IMDb ID. Undefined means it was not cached.
  getImdbId(type: 'movie' | 'series', tmdbId: number): string | false | undefined {
    const key = `${type}:${tmdbId}`;
    return this.idMappingCache.get(key) ?? this.missingIdCache.get(key);
  }

  setImdbId(type: 'movie' | 'series', tmdbId: number, imdbId: string): void {
    const key = `${type}:${tmdbId}`;
    this.idMappingCache.set(key, imdbId);
    this.missingIdCache.delete(key);
  }

  setMissingImdbId(type: 'movie' | 'series', tmdbId: number): void {
    this.missingIdCache.set(`${type}:${tmdbId}`, false);
  }

  // Stats and flush
  clearAll(): void {
    this.catalogCache.clear();
    this.idMappingCache.clear();
    this.missingIdCache.clear();
  }

  getStats(): { catalogSize: number; idMapSize: number } {
    return {
      catalogSize: this.catalogCache.size,
      idMapSize: this.idMappingCache.size
    };
  }
}

export const cacheService = new CacheService();
