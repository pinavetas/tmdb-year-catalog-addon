import { createHash } from 'node:crypto';
import app from './app.js';
import { CONFIG } from './config.js';
import type { CatalogBlock } from './services/cacheService.js';
import type { WorkersCatalogCache } from './services/tmdbClient.js';

interface WorkerCache {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
}

function catalogCache(request: Request): WorkersCatalogCache {
  const cache = (globalThis as typeof globalThis & { caches: { default: WorkerCache } }).caches.default;
  const url = new URL(request.url);
  const cacheKey = (key: string) => {
    const digest = createHash('sha256').update(key).digest('hex');
    return new URL(`/_cache/catalog-v1/${digest}`, url.origin).href;
  };
  return {
    async read(key) {
      const response = await cache.match(cacheKey(key));
      return response ? await response.json() as CatalogBlock : undefined;
    },
    async write(key, block) {
      await cache.put(cacheKey(key), new Response(JSON.stringify(block), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': `public, max-age=${CONFIG.HTTP_CACHE_CATALOG_CDN_S}`
        }
      }));
    }
  };
}

export default {
  fetch(request: Request): Response | Promise<Response> {
    return app.fetch(request, { workersCatalogCache: catalogCache(request) });
  }
};
