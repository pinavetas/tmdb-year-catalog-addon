import { CONFIG } from '../config.js';
import { fetchJson, mapWithConcurrency, UpstreamError } from '../kit/upstream.js';
import { SharedImdbIds } from './sharedImdbIds.js';
import { cacheService, type CatalogBlock } from './cacheService.js';
import { SEARCH_GENRES, type ParsedFilters } from './queryParser.js';
import type { MetaPreview } from '../types/stremio.js';
import type { AddonUserConfig } from '../types/config.js';
import type { TmdbDiscoverResponse, TmdbExternalIds, TmdbMovieItem, TmdbTvItem } from '../types/tmdb.js';

type TmdbItem = TmdbMovieItem | TmdbTvItem;
type MediaType = 'movie' | 'series';
type ResolvedCatalogBlock = { block: CatalogBlock; complete: boolean };
export interface WorkersCatalogCache {
  read(key: string): Promise<CatalogBlock | undefined>;
  write(key: string, block: CatalogBlock): Promise<void>;
}

const WORKERS_SUBREQUEST_BUDGET = 48;

/** Tiempo máximo de espera por request a TMDB (ms) */
const FETCH_TIMEOUT_MS = 8000;
/** Número máximo de reintentos ante errores de red, 429 o 5xx */
const MAX_RETRIES = 2;
/** Tamaño de página fijo de la API de TMDB */
const TMDB_PAGE_SIZE = 20;
/** TMDB no devuelve más allá de la página 500 en discover/search */
const TMDB_MAX_PAGE = 500;

/** Error de TMDB que no debe cachearse (clave inválida, caída del servicio, timeout...) */
export class TmdbError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'TmdbError';
  }
}


/**
 * TMDB genre IDs of the requested genre keys for a media type (deduplicated).
 * Returns null if any genre does not exist for that type (e.g. Horror for series).
 */
function genreIdsFor(type: MediaType, genres: ParsedFilters['genres']): number[] | null {
  if (!genres || genres.length === 0) return [];
  const ids = new Set<number>();
  for (const key of genres) {
    const typed = type === 'movie' ? SEARCH_GENRES[key].movie : SEARCH_GENRES[key].tv;
    if (typed.length === 0) return null;
    typed.forEach((id) => ids.add(id));
  }
  return [...ids];
}

/**
 * Genre searches use /discover. If a genre has no TMDB equivalent for this media type,
 * fall back to a plain title search with the original words.
 */
function resolveSearchGenres(type: MediaType, filters: ParsedFilters): ParsedFilters {
  if (!filters.genres || genreIdsFor(type, filters.genres) !== null) return filters;
  const { genres: _genres, genreText, ...rest } = filters;
  return { ...rest, searchTitle: genreText };
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Bilingual dictionary of official TMDB genre IDs */
export const TMDB_GENRES: Record<number, { en: string; es: string }> = {
  28: { en: 'Action', es: 'Acción' },
  12: { en: 'Adventure', es: 'Aventura' },
  16: { en: 'Animation', es: 'Animación' },
  35: { en: 'Comedy', es: 'Comedia' },
  80: { en: 'Crime', es: 'Crimen' },
  99: { en: 'Documentary', es: 'Documental' },
  18: { en: 'Drama', es: 'Drama' },
  10751: { en: 'Family', es: 'Familia' },
  14: { en: 'Fantasy', es: 'Fantasía' },
  36: { en: 'History', es: 'Historia' },
  27: { en: 'Horror', es: 'Terror' },
  10402: { en: 'Music', es: 'Música' },
  9648: { en: 'Mystery', es: 'Misterio' },
  10749: { en: 'Romance', es: 'Romance' },
  878: { en: 'Sci-Fi', es: 'Ciencia Ficción' },
  10770: { en: 'TV Movie', es: 'Película de TV' },
  53: { en: 'Thriller', es: 'Suspense' },
  10752: { en: 'War', es: 'Bélica' },
  37: { en: 'Western', es: 'Western' },
  10759: { en: 'Action & Adventure', es: 'Acción y Aventura' },
  10762: { en: 'Kids', es: 'Infantil' },
  10763: { en: 'News', es: 'Noticias' },
  10764: { en: 'Reality', es: 'Reality' },
  10765: { en: 'Sci-Fi & Fantasy', es: 'Ciencia Ficción y Fantasía' },
  10766: { en: 'Soap', es: 'Telenovela' },
  10767: { en: 'Talk', es: 'Talk Show' },
  10768: { en: 'War & Politics', es: 'Bélica y Política' }
};

export class TmdbClient {
  private baseUrl = 'https://api.themoviedb.org/3';
  private readonly sharedIds: SharedImdbIds;
  private readonly pendingBlocks = new Map<string, Promise<ResolvedCatalogBlock>>();
  private readonly pendingIds = new Map<string, Promise<string | null>>();
  private defaultApiKey: string;
  private subrequestsLeft = WORKERS_SUBREQUEST_BUDGET;

  constructor(apiKey?: string, private readonly workersCache?: WorkersCatalogCache) {
    this.defaultApiKey = apiKey ?? CONFIG.TMDB_API_KEY;
    this.sharedIds = new SharedImdbIds(workersCache ? '' : undefined);
  }

  private reserveSubrequest(): void {
    if (this.subrequestsLeft <= 0) throw new TmdbError('Workers subrequest budget exhausted');
    this.subrequestsLeft--;
  }

  /**
   * Builds request URL and authentication headers. TMDB accepts v3 keys as query param
   * (`api_key`) or v4 read access tokens (JWT) as `Authorization: Bearer` header.
   */
  private buildRequest(path: string, params: URLSearchParams, apiKey: string): { url: string; headers: Record<string, string> } {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (apiKey.includes('.')) {
      headers.Authorization = `Bearer ${apiKey}`;
    } else {
      params.set('api_key', apiKey);
    }
    return { url: `${this.baseUrl}${path}?${params.toString()}`, headers };
  }

  /**
   * GET JSON with timeout and retries on 429 (rate limit), 5xx and network errors (shared kit
   * helper, which originated here). Throws TmdbError if the final response is unsuccessful.
   */
  private async getJson<T>(path: string, params: URLSearchParams, apiKey: string): Promise<T> {
    if (this.workersCache) this.reserveSubrequest();
    const { url, headers } = this.buildRequest(path, params, apiKey);
    try {
      return await fetchJson<T>(url, {
        headers,
        timeoutMs: FETCH_TIMEOUT_MS,
        retries: this.workersCache ? 0 : MAX_RETRIES,
        redirect: this.workersCache ? 'manual' : undefined,
        label: `TMDB ${path}`
      });
    } catch (err) {
      if (err instanceof UpstreamError) throw new TmdbError(err.message, err.status);
      throw new TmdbError(`TMDB unreachable at ${path}: ${String(err)}`);
    }
  }

  /** True if a server-wide default TMDB key is configured (TMDB_API_KEY). */
  hasApiKey(): boolean {
    return this.defaultApiKey.trim().length > 0;
  }

  async getCatalog(type: MediaType, filters: ParsedFilters, userConfig?: AddonUserConfig): Promise<MetaPreview[]> {
    return (await this.getCatalogResult(type, filters, userConfig)).metas;
  }

  /**
   * Like getCatalog, but also indicates whether the result is complete. If IMDb ID resolution
   * failed transiently (rate limit, timeout...), `complete` is false and the result is not
   * stored in long-term cache to avoid pinning an incomplete list for hours.
   */
  async getCatalogResult(
    type: MediaType,
    requestFilters: ParsedFilters,
    userConfig?: AddonUserConfig
  ): Promise<{ metas: MetaPreview[]; complete: boolean }> {
    const filters = resolveSearchGenres(type, requestFilters);
    const apiKey = userConfig?.tmdbApiKey?.trim() || this.defaultApiKey;
    if (!apiKey) {
      throw new TmdbError('No TMDB API key configured. You must configure the addon with your TMDB key at /configure');
    }

    const minVotes =
      type === 'movie'
        ? userConfig?.minVotesMovie ?? CONFIG.DEFAULT_MIN_VOTES_MOVIE
        : userConfig?.minVotesSeries ?? CONFIG.DEFAULT_MIN_VOTES_SERIES;

    const userLang = userConfig?.language || 'en';
    const tmdbLang = userLang === 'es' ? 'es-ES' : 'en-US';
    const rpdbKey = userConfig?.rpdbKey?.trim();
    const { skip, ...queryFilters } = filters;
    const queryKey = `${type}:${JSON.stringify(queryFilters)}:${minVotes}:${tmdbLang}:${rpdbKey || ''}`;
    const fetchPage = (page: number) => {
      if (filters.trending) {
        const path = `/trending/${type === 'movie' ? 'movie' : 'tv'}/week`;
        const params = new URLSearchParams({ language: tmdbLang, page: String(page) });
        return this.getJson<TmdbDiscoverResponse<TmdbItem>>(path, params, apiKey);
      }
      if (filters.searchTitle) return this.searchPage(type, filters, page, apiKey, tmdbLang);
      return this.discoverPage(type, filters, page, minVotes, apiKey, tmdbLang);
    };
    const minRating = filters.searchTitle ? filters.voteAverageGte : undefined;

    // Stremio counts titles already delivered. A TMDB block can shrink after filtering
    // and IMDb ID lookup, so advance by its visible count, including across empty blocks.
    const pagesPerBlock = this.workersCache ? 1 : CONFIG.CATALOG_PAGE_SIZE / TMDB_PAGE_SIZE;
    let remaining = skip;
    let complete = true;
    for (let firstPage = 1; firstPage <= TMDB_MAX_PAGE; firstPage += pagesPerBlock) {
      const cacheKey = `${queryKey}:${firstPage}`;
      let block = this.workersCache ? undefined : cacheService.getCatalog(cacheKey);
      if (this.workersCache) {
        // A Worker isolates I/O by request. Share completed blocks via the Cache API,
        // with credentials included in the hash so a cached block cannot bypass TMDB auth.
        const workerKey = JSON.stringify([apiKey, cacheKey]);
        this.reserveSubrequest();
        block = await this.workersCache.read(workerKey);
        if (!block) {
          const resolved = await this.resolveCatalogBlock(type, firstPage, pagesPerBlock, fetchPage, apiKey, userLang, rpdbKey, minRating);
          block = resolved.block;
          if (resolved.complete) {
            this.reserveSubrequest();
            await this.workersCache.write(workerKey, block);
          } else {
            return { metas: [], complete: false };
          }
        }
      }
      if (!block) {
        const pendingKey = JSON.stringify([apiKey, cacheKey]);
        let pending = this.pendingBlocks.get(pendingKey);
        if (!pending) {
          pending = this.resolveCatalogBlock(type, firstPage, pagesPerBlock, fetchPage, apiKey, userLang, rpdbKey, minRating)
            .then((resolved) => {
              if (resolved.complete) cacheService.setCatalog(cacheKey, resolved.block);
              return resolved;
            })
            .finally(() => this.pendingBlocks.delete(pendingKey));
          this.pendingBlocks.set(pendingKey, pending);
        }
        const resolved = await pending;
        block = resolved.block;
        if (!resolved.complete) complete = false;
      }
      if (remaining < block.metas.length) return { metas: block.metas.slice(remaining), complete };
      if (!block.hasMore) break;
      remaining -= block.metas.length;
    }
    return { metas: [], complete };
  }

  private async resolveCatalogBlock(
    type: MediaType,
    firstPage: number,
    pagesPerBlock: number,
    fetchPage: (page: number) => Promise<TmdbDiscoverResponse<TmdbItem>>,
    apiKey: string,
    userLang: NonNullable<AddonUserConfig['language']>,
    rpdbKey: string | undefined,
    minRating: number | undefined,
  ): Promise<ResolvedCatalogBlock> {
    const first = await fetchPage(firstPage);
    const totalPages = Math.min(first.total_pages || 0, TMDB_MAX_PAGE);
    const lastPage = Math.min(totalPages, firstPage + pagesPerBlock - 1);
    const rest = await Promise.all(
      Array.from({ length: Math.max(0, lastPage - firstPage) }, (_, i) => fetchPage(firstPage + i + 1))
    );

    const seen = new Set<number>();
    const items: TmdbItem[] = [];
    let expectedPage = firstPage;
    for (const page of [first, ...rest]) {
      // Some TMDB lists can repeat page 1 when the page parameter is ignored.
      if (page.page !== expectedPage) break;
      expectedPage++;
      for (const item of page.results || []) {
        if (item.adult || seen.has(item.id)) continue;
        seen.add(item.id);
        if (minRating === undefined || item.vote_average >= minRating) items.push(item);
      }
    }

    // Resolve IMDb IDs with bounded concurrency (respects TMDB rate limits)
    let complete = true;
    const unresolved = await this.sharedIds.loadMissing(type, items.map(item => item.id));
    if (this.workersCache) {
      const uncachedIds = items.filter(item => cacheService.getImdbId(type, item.id) === undefined).length;
      if (uncachedIds + 1 > this.subrequestsLeft) throw new TmdbError('Workers subrequest budget exhausted');
    }
    const imdbIds = await mapWithConcurrency(items, this.workersCache ? 6 : CONFIG.TMDB_CONCURRENCY, async (item) => {
      try {
        return await this.lookupImdbId(type, item.id, apiKey);
      } catch (err) {
        complete = false;
        console.error(`[TMDB] Failed to resolve IMDb ID for ${type} ${item.id}:`, err instanceof Error ? err.message : err);
        return null;
      }
    });

    await this.sharedIds.saveResolved(type, unresolved);

    // Only titles with valid IMDb IDs ('tt...') are returned so stream addons
    // (Torrentio, Comet, etc.) and player metadata providers can resolve streams.
    const metas: MetaPreview[] = [];
    items.forEach((item, i) => {
      const imdbId = imdbIds[i];
      if (imdbId) metas.push(this.toMetaPreview(type, item, imdbId, userLang, rpdbKey));
    });

    return { block: { metas, hasMore: expectedPage === lastPage + 1 && lastPage < totalPages }, complete };
  }

  /** Page of /discover/movie or /discover/tv */
  private async discoverPage(
    type: MediaType,
    filters: ParsedFilters,
    page: number,
    minVotes: number,
    apiKey: string,
    language = CONFIG.TMDB_LANGUAGE
  ): Promise<TmdbDiscoverResponse<TmdbItem>> {
    const isMovie = type === 'movie';
    const params = new URLSearchParams({
      page: String(page),
      language,
      include_adult: 'false',
      'vote_count.gte': String(minVotes),
      sort_by: filters.sortBy ?? 'vote_average.desc'
    });

    if (isMovie) params.set('include_video', 'false');

    // Origin country: multiple country codes combined with OR via '|'
    if (filters.countries && filters.countries.length > 0) {
      params.set('with_origin_country', filters.countries.join('|'));
    }

    if (filters.voteAverageGte !== undefined) {
      params.set('vote_average.gte', String(filters.voteAverageGte));
    }

    // Genres from search ("horror", "comedy drama"): ',' = AND in TMDB Discover
    const genreIds = genreIdsFor(type, filters.genres);
    if (genreIds && genreIds.length > 0) {
      params.set('with_genres', genreIds.join(','));
    }

    // Release date range: upper bound never exceeds today to avoid unreleased titles
    const today = isoDate(new Date());
    let dateGte = filters.releaseDateGte;
    let dateLte = today;

    if (filters.year !== undefined) {
      dateGte = `${filters.year}-01-01`;
      dateLte = `${filters.year}-12-31`;
    } else {
      if (filters.yearGte !== undefined) dateGte = `${filters.yearGte}-01-01`;
      if (filters.yearLte !== undefined) dateLte = `${filters.yearLte}-12-31`;
    }
    if (dateLte > today) dateLte = today;

    const dateField = isMovie ? 'primary_release_date' : 'first_air_date';
    if (dateGte) params.set(`${dateField}.gte`, dateGte);
    params.set(`${dateField}.lte`, dateLte);

    return this.getJson<TmdbDiscoverResponse<TmdbItem>>(isMovie ? '/discover/movie' : '/discover/tv', params, apiKey);
  }

  /** Page of /search/movie or /search/tv */
  private async searchPage(
    type: MediaType,
    filters: ParsedFilters,
    page: number,
    apiKey: string,
    language = CONFIG.TMDB_LANGUAGE
  ): Promise<TmdbDiscoverResponse<TmdbItem>> {
    const isMovie = type === 'movie';
    const params = new URLSearchParams({
      query: filters.searchTitle ?? '',
      page: String(page),
      language,
      include_adult: 'false'
    });

    if (filters.year !== undefined) {
      params.set(isMovie ? 'primary_release_year' : 'first_air_date_year', String(filters.year));
    }

    return this.getJson<TmdbDiscoverResponse<TmdbItem>>(isMovie ? '/search/movie' : '/search/tv', params, apiKey);
  }

  /**
   * Retrieves IMDb ID (e.g. tt1283515) using cache and TMDB external_ids endpoint.
   * Returns null if title has no IMDb ID or if TMDB fails.
   */
  async getImdbId(type: MediaType, tmdbId: number, apiKey?: string): Promise<string | null> {
    try {
      return await this.lookupImdbId(type, tmdbId, apiKey || this.defaultApiKey);
    } catch (err) {
      console.error(`[TMDB] Failed to resolve IMDb ID for ${type} ${tmdbId}:`, err instanceof Error ? err.message : err);
      return null;
    }
  }

  /** Same as getImdbId but propagates TMDB errors. */
  private async lookupImdbId(type: MediaType, tmdbId: number, apiKey: string): Promise<string | null> {
    const cached = cacheService.getImdbId(type, tmdbId);
    if (cached !== undefined) return cached || null;

    // A rejected credential must never break another installation's concurrent lookup.
    const key = JSON.stringify([type, tmdbId, apiKey]);
    const pending = this.pendingIds.get(key);
    if (pending) return pending;
    const request = this.fetchImdbId(type, tmdbId, apiKey).finally(() => this.pendingIds.delete(key));
    this.pendingIds.set(key, request);
    return request;
  }

  private async fetchImdbId(type: MediaType, tmdbId: number, apiKey: string): Promise<string | null> {
    const path = type === 'movie' ? `/movie/${tmdbId}/external_ids` : `/tv/${tmdbId}/external_ids`;
    const data = await this.getJson<TmdbExternalIds>(path, new URLSearchParams(), apiKey);
    if (data.imdb_id && /^tt\d+$/.test(data.imdb_id)) {
      cacheService.setImdbId(type, tmdbId, data.imdb_id);
      return data.imdb_id;
    }
    if (data.imdb_id === null) cacheService.setMissingImdbId(type, tmdbId);
    return null;
  }

  /** Maps raw TMDB item to Stremio MetaPreview */
  private toMetaPreview(
    type: MediaType,
    item: TmdbItem,
    imdbId: string,
    userLang: 'en' | 'es' = 'en',
    rpdbKey?: string
  ): MetaPreview {
    const isMovie = type === 'movie';
    const isEs = userLang === 'es';
    const name = isMovie ? (item as TmdbMovieItem).title : (item as TmdbTvItem).name;
    const dateStr = isMovie ? (item as TmdbMovieItem).release_date : (item as TmdbTvItem).first_air_date;
    const year = dateStr ? dateStr.substring(0, 4) : '';
    const rating = item.vote_average ? item.vote_average.toFixed(1) : '';
    const backdropUrl = item.backdrop_path ? `https://image.tmdb.org/t/p/w1280${item.backdrop_path}` : undefined;

    // If user configured RPDB key, route poster via RPDB CDN which stamps rating badges
    const poster = rpdbKey
      ? `https://api.ratingposterdb.com/${encodeURIComponent(rpdbKey)}/imdb/poster-default/${imdbId}.jpg?fallback=true`
      : (item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : undefined);

    // Bilingual mapping of official TMDB genres
    const genres = item.genre_ids
      ?.map((id) => TMDB_GENRES[id]?.[userLang] || TMDB_GENRES[id]?.en)
      .filter((g): g is string => Boolean(g));

    // releaseInfo appears top left next to release year (e.g. "2026 · TMDB 8.6")
    const releaseInfo = year && rating ? `${year} · TMDB ${rating}` : (year || undefined);

    // Description is the clean movie overview without duplicated scores
    const description = item.overview || undefined;

    return {
      id: imdbId,
      type,
      name: name || (isEs ? 'Desconocido' : 'Unknown'),
      poster,
      posterShape: 'poster',
      background: backdropUrl,
      description,
      releaseInfo,
      // We deliberately omit imdbRating to avoid Stremio hardcoding its yellow [IMDb] badge
      // next to a score that originates from TMDB.
      genres: genres && genres.length > 0 ? genres : undefined
    };
  }
}

export const tmdbClient = new TmdbClient();
