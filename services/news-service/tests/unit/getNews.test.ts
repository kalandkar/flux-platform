import { AxiosInstance } from 'axios';
import { cacheGet, cacheSet } from '@/cache';
import { logger } from '@/logger';

jest.mock('@/cache');
jest.mock('@/logger', () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

/**
 * Rate limiter mock:
 * - Applies to all isolated module requires
 * - Executes scheduled function immediately
 * - Stubs event listeners to prevent errors
 */
jest.mock('@/modules/newsLimiter', () => ({
  newsLimiter: {
    schedule: jest.fn((fn: any) => fn()),
    on: jest.fn(),
  },
}));

const createAxiosClient = (): AxiosInstance =>
({
  get: jest.fn(),
} as unknown as AxiosInstance);

/**
 * Schema-valid article factory
 * Only required fields are populated with realistic values
 */
const createValidArticle = (overrides: Partial<any> = {}) => ({
  article_id: 'id-1',
  link: 'https://example.com',

  title: 'Title',
  description: 'Description',
  content: null,

  keywords: [],
  creator: null,

  language: 'en',
  country: ['us'],
  category: ['business'],

  datatype: 'news',

  pubDate: '2024-01-01 10:00:00',
  pubDateTZ: 'UTC',
  fetched_at: '2024-01-01 10:00:00',

  image_url: null,
  video_url: null,

  source_id: 'src',
  source_name: 'Source',
  source_priority: 1,
  source_url: 'https://source.com',
  source_icon: 'https://source.com/icon.png',

  sentiment: null,
  sentiment_stats: null,

  ai_tag: null,
  ai_region: null,
  ai_org: null,
  ai_summary: null,

  duplicate: false,

  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('getNews (unit)', () => {
  /**
   * Purpose:
   * Verifies cache fast-path behavior:
   * - Cached data is returned immediately
   * - Network call is skipped
   */
  test('returns cached news without invoking API', async () => {
    let getNews: any;

    jest.isolateModules(() => {
      // synchronous require — NOT async import
      getNews = require('@/modules/getNews').getNews;
    });

    (cacheGet as jest.Mock).mockResolvedValue([
      { id: 'cached-id', title: 'Cached News' },
    ]);

    const axiosClient = createAxiosClient();

    const result = await getNews({
      apiKey: 'key',
      axiosClient,
    });

    expect(result.source).toBe('cache');
    expect(axiosClient.get).not.toHaveBeenCalled();
  });

  /**
   * Purpose:
   * Verifies single-flight behavior:
   * - Concurrent requests are deduplicated
   * - Only one API request is executed
   */
  test('deduplicates concurrent requests using single-flight', async () => {
    let getNews: any;

    jest.isolateModules(() => {
      // synchronous require — NOT async import
      getNews = require('@/modules/getNews').getNews;
    });

    (cacheGet as jest.Mock).mockResolvedValue(null);

    const axiosClient = createAxiosClient();

    (axiosClient.get as jest.Mock).mockResolvedValue({
      data: {
        status: 'success',
        totalResults: 1,
        results: [createValidArticle()],
      },
    });

    await Promise.all([
      getNews({ apiKey: 'key', axiosClient }),
      getNews({ apiKey: 'key', axiosClient }),
    ]);

    expect(axiosClient.get).toHaveBeenCalledTimes(1);
  });

  /**
   * Purpose:
   * Verifies successful API fetch behavior:
   * - Schema validation passes
   * - Data is transformed correctly
   * - Result is cached
   */
  test('fetches news from API and caches the result', async () => {
    let getNews: any;

    jest.isolateModules(() => {
      // synchronous require — NOT async import
      getNews = require('@/modules/getNews').getNews;
    });

    (cacheGet as jest.Mock).mockResolvedValue(null);

    const axiosClient = createAxiosClient();

    (axiosClient.get as jest.Mock).mockResolvedValue({
      data: {
        status: 'success',
        totalResults: 1,
        results: [
          createValidArticle({ article_id: '42' }),
        ],
      },
    });

    const result = await getNews({
      apiKey: 'key',
      axiosClient,
    });

    expect(result.source).toBe('api');
    expect(cacheSet).toHaveBeenCalled();
    expect(result.data[0].id).toBe('42');
  });

  /**
   * Purpose:
   * Verifies Tolerant Reader behavior on drifted NewsData.io payloads:
   * - Unused AI/sentiment fields with new shapes are ignored
   * - Nullable/absent optional fields map cleanly to NewsCard
   */
  test('accepts drifted NewsData.io payload shapes', async () => {
    let getNews: any;

    jest.isolateModules(() => {
      getNews = require('@/modules/getNews').getNews;
    });

    (cacheGet as jest.Mock).mockResolvedValue(null);

    const axiosClient = createAxiosClient();

    (axiosClient.get as jest.Mock).mockResolvedValue({
      data: {
        status: 'success',
        totalResults: 1,
        results: [
          {
            article_id: 'drift-1',
            link: 'https://example.com/telecom',
            title: 'Telecom Update',
            datatype: 'news',
            pubDate: '2026-10-01 12:00:00',
            source_id: 'reuters',
            description: null,
            image_url: null,
            keywords: null,
            creator: null,
            sentiment_stats: { negative: 0.77, neutral: 1.42, positive: 97.81 },
            ai_tag: ['telecom'],
            unexpected_future_field: { nested: true },
          },
        ],
      },
    });

    const result = await getNews({
      apiKey: 'key',
      axiosClient,
    });

    expect(result.source).toBe('api');
    expect(result.data).toEqual([
      {
        id: 'drift-1',
        title: 'Telecom Update',
        description: null,
        image: null,
        url: 'https://example.com/telecom',
        source: 'reuters',
        publishedAt: '2026-10-01 12:00:00',
        category: [],
      },
    ]);
    expect(cacheSet).toHaveBeenCalled();
  });

  /**
   * Purpose:
   * Verifies degradable enrichment fields fall back without dropping the article.
   */
  test('degrades malformed enrichment fields without dropping the article', async () => {
    let getNews: any;

    jest.isolateModules(() => {
      getNews = require('@/modules/getNews').getNews;
    });

    (cacheGet as jest.Mock).mockResolvedValue(null);

    const axiosClient = createAxiosClient();

    (axiosClient.get as jest.Mock).mockResolvedValue({
      data: {
        status: 'success',
        totalResults: 1,
        results: [
          createValidArticle({
            article_id: 'degrade-1',
            image_url: 'not-a-url',
            category: 'business', // non-array
            description: 12345, // non-string
          }),
        ],
      },
    });

    const result = await getNews({
      apiKey: 'key',
      axiosClient,
    });

    expect(result.data).toHaveLength(1);
    expect(result.data[0].id).toBe('degrade-1');
    expect(result.data[0].image).toBeNull();
    expect(result.data[0].category).toEqual([]);
    expect(result.data[0].description).toBeNull();
  });

  /**
   * Purpose:
   * Verifies per-article quarantine:
   * - Valid articles in a mixed batch are returned and cached
   * - Malformed articles are dropped and logged via warn telemetry
   */
  test('quarantines malformed articles and returns valid ones', async () => {
    let getNews: any;

    jest.isolateModules(() => {
      getNews = require('@/modules/getNews').getNews;
    });

    (cacheGet as jest.Mock).mockResolvedValue(null);

    const axiosClient = createAxiosClient();

    (axiosClient.get as jest.Mock).mockResolvedValue({
      data: {
        status: 'success',
        totalResults: 2,
        results: [
          createValidArticle({ article_id: 'valid-1', title: 'Valid Article' }),
          {
            datatype: 'news',
            article_id: 'bad-1',
            link: 'not-a-valid-url',
            // missing title, pubDate, source_id
          },
        ],
      },
    });

    const result = await getNews({
      apiKey: 'key',
      axiosClient,
    });

    expect(result.data).toHaveLength(1);
    expect(result.data[0].id).toBe('valid-1');
    expect(cacheSet).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        droppedCount: 1,
        totalCount: 2,
        sampleIssues: expect.any(Array),
      }),
      'Dropped malformed news articles during tolerant parse'
    );
  });

  /**
   * Purpose:
   * Verifies total-failure tripwire:
   * - When news items exist and all fail validation, throw NEWS_SCHEMA_MISMATCH
   * - Repeated total failures trip the circuit breaker
   */
  test('throws NEWS_SCHEMA_MISMATCH and trips circuit breaker when all articles fail', async () => {
    let getNews: any;

    jest.isolateModules(() => {
      getNews = require('@/modules/getNews').getNews;
    });

    (cacheGet as jest.Mock).mockResolvedValue(null);

    const axiosClient = createAxiosClient();

    (axiosClient.get as jest.Mock).mockResolvedValue({
      data: {
        status: 'success',
        totalResults: 1,
        results: [
          {
            // intentionally incomplete article
            datatype: 'news',
            title: 'Invalid',
          },
        ],
      },
    });

    for (let i = 0; i < 3; i++) {
      await expect(
        getNews({ apiKey: 'key', axiosClient })
      ).rejects.toThrow('NEWS_SCHEMA_MISMATCH');
    }

    await expect(
      getNews({ apiKey: 'key', axiosClient })
    ).rejects.toThrow('circuit breaker');

    expect(cacheSet).not.toHaveBeenCalled();
    expect(axiosClient.get).toHaveBeenCalledTimes(3);
  });

  /**
   * Purpose:
   * Verifies empty news batch does not trip the total-failure tripwire.
   */
  test('returns empty array without throwing when no news items are present', async () => {
    let getNews: any;

    jest.isolateModules(() => {
      getNews = require('@/modules/getNews').getNews;
    });

    (cacheGet as jest.Mock).mockResolvedValue(null);

    const axiosClient = createAxiosClient();

    (axiosClient.get as jest.Mock).mockResolvedValue({
      data: {
        status: 'success',
        totalResults: 0,
        results: [],
      },
    });

    const result = await getNews({
      apiKey: 'key',
      axiosClient,
    });

    expect(result).toEqual({
      source: 'api',
      scope: 'global',
      data: [],
    });
    expect(cacheSet).toHaveBeenCalled();
  });

  /**
   * Purpose:
   * Verifies envelope validation rejects missing results or error status.
   */
  test('throws NEWS_SCHEMA_MISMATCH when response envelope is invalid or status is error', async () => {
    let getNews: any;

    jest.isolateModules(() => {
      getNews = require('@/modules/getNews').getNews;
    });

    (cacheGet as jest.Mock).mockResolvedValue(null);

    const axiosClient = createAxiosClient();

    (axiosClient.get as jest.Mock).mockResolvedValueOnce({
      data: {
        status: 'success',
        // missing results
      },
    });

    await expect(
      getNews({ apiKey: 'key', axiosClient })
    ).rejects.toThrow('NEWS_SCHEMA_MISMATCH');

    (axiosClient.get as jest.Mock).mockResolvedValueOnce({
      data: {
        status: 'error',
        results: [],
      },
    });

    await expect(
      getNews({ apiKey: 'key', axiosClient })
    ).rejects.toThrow('NEWS_SCHEMA_MISMATCH');

    expect(cacheSet).not.toHaveBeenCalled();
  });

  /**
   * Purpose:
   * Verifies circuit breaker behavior:
   * - Breaker opens after repeated network failures
   * - Subsequent calls fail immediately
  */
  test('opens circuit breaker after repeated network failures', async () => {
    let getNews: any;

    jest.isolateModules(() => {
      // synchronous require — NOT async import
      getNews = require('@/modules/getNews').getNews;
    });

    (cacheGet as jest.Mock).mockResolvedValue(null);

    const axiosClient = createAxiosClient();

    (axiosClient.get as jest.Mock).mockRejectedValue({
      code: 'ETIMEDOUT',
    });

    for (let i = 0; i < 3; i++) {
      await expect(
        getNews({ apiKey: 'key', axiosClient })
      ).rejects.toBeDefined();
    }

    await expect(
      getNews({ apiKey: 'key', axiosClient })
    ).rejects.toThrow('circuit breaker');

    expect(axiosClient.get).toHaveBeenCalledTimes(3);
  });
});
