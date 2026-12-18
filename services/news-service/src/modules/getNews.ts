import { AxiosInstance } from "axios";
import {
  NewsApiResponseSchema,
  ArticleSchema,
  Article
} from "../schemas/news.schema";
import { NewsCard, NewsDataResponse } from "../interfaces/news";
import { newsLimiter } from "./newsLimiter";
import { logger } from "../logger";
import { cacheGet, cacheSet } from "../cache";
import { NEWS_CACHE_KEY } from "../constants/news";

newsLimiter.on("queued", () => {
  logger.warn("News request queued due to rate limit");
});

newsLimiter.on("executing", () => {
  logger.info("News request executing from queue");
});

const NEWS_CACHE_TTL = 12 * 60; // 12 minutes

const BASE_URL = "https://newsdata.io/api/1/latest";

// -------------------------------------------------
// Circuit Breaker (News API)
// -------------------------------------------------
let consecutiveFailures = 0;
let breakerOpenUntil = 0;

const FAILURE_THRESHOLD = 3;    // failures before opening breaker
const COOLDOWN_MS = 15 * 60_000; // 15 minutes

const inFlight = new Map<string, Promise<NewsDataResponse>>();

/**
 * Fetch top news by global scope & categories
 */
export async function getNews({
  categories = ["business", "technology", "politics"],
  language = "en",
  apiKey = "",
  axiosClient
}: {
  categories?: string[];
  language?: string;
  apiKey: string;
  axiosClient: AxiosInstance
}): Promise<NewsDataResponse> {
  const now = Date.now();
  const cacheKey = getNewsCacheKey("global", categories, language);

  // -------------------------------------------------
  // CACHE HIT (FAST PATH – NOT RATE LIMITED)
  // -------------------------------------------------
  const cached = await cacheGet<NewsCard[]>(cacheKey);
  if (cached?.length) {
    logger.debug("Serving news from cache");
    return {
      source: "cache",
      scope: "global",
      data: cached
    };
  }

  // CIRCUIT BREAKER CHECK (after cache)
  if (breakerOpenUntil > now) {
    throw new Error("News API circuit breaker open");
  }

  // SINGLE-FLIGHT
  if (inFlight.has(cacheKey)) {
    logger.debug("Awaiting in-flight news fetch");
    return inFlight.get(cacheKey)!;
  }

  // RATE-LIMIT ONLY THE NETWORK CALL
  const promise = newsLimiter
    .schedule(() =>
      fetchAndCacheNews({
        categories,
        language,
        apiKey,
        axiosClient,
        cacheKey
      })
    )
    .finally(() => {
      inFlight.delete(cacheKey);
    });

  inFlight.set(cacheKey, promise);
  return promise;
}

async function fetchAndCacheNews({
  categories,
  language,
  apiKey,
  axiosClient,
  cacheKey
}: {
  categories: string[];
  language: string;
  apiKey: string;
  axiosClient: AxiosInstance;
  cacheKey: string;
}): Promise<NewsDataResponse> {
  try {
    const response = await axiosClient.get(BASE_URL, {
        timeout: 10_000,
        params: {
          apikey: apiKey,
          category: categories.join(","),
          language
        }
      });


    // 1. Validate outer envelope
    const envelope = NewsApiResponseSchema.safeParse(response.data);
    if (!envelope.success || envelope.data.status !== "success") {
      logger.warn(
        {
          status: envelope.success ? envelope.data.status : response.data?.status,
          issues: envelope.success ? undefined : envelope.error.issues,
        },
        "News API schema mismatch"
      );
      throw new Error("NEWS_SCHEMA_MISMATCH");
    }

    // 2. Defensively filter for news items
    const newsOnly = envelope.data.results.filter(
      (item): item is Record<string, unknown> =>
        typeof item === "object" &&
        item !== null &&
        (item as Record<string, unknown>).datatype === "news"
    );

    // 3. Per-article tolerant validation with quarantine
    const validArticles: Article[] = [];
    let droppedCount = 0;
    const sampleIssues: unknown[] = [];

    for (const item of newsOnly) {
      const parsed = ArticleSchema.safeParse(item);
      if (parsed.success) {
        validArticles.push(parsed.data);
      } else {
        droppedCount++;
        if (sampleIssues.length < 3) {
          sampleIssues.push(parsed.error.issues);
        }
      }
    }

    // 4. Drift telemetry (non-fatal)
    if (droppedCount > 0) {
      logger.warn(
        { droppedCount, totalCount: newsOnly.length, sampleIssues },
        "Dropped malformed news articles during tolerant parse"
      );
    }

    // 5. Total-failure tripwire (empty batch is valid)
    if (newsOnly.length > 0 && validArticles.length === 0) {
      logger.warn(
        { totalCount: newsOnly.length, sampleIssues },
        "All news articles failed tolerant validation"
      );
      throw new Error("NEWS_SCHEMA_MISMATCH");
    }

    const newsCards = validArticles.map((article: Article): NewsCard => ({
      id: article.article_id,
      title: article.title,
      description: article.description,
      image: article.image_url,
      url: article.link,
      source: article.source_id,
      publishedAt: article.pubDate,
      category: article.category
    }));

    // Cache news
    await cacheSet(cacheKey, newsCards, NEWS_CACHE_TTL);

    consecutiveFailures = 0;
    breakerOpenUntil = 0;

    const newsResponse: NewsDataResponse = {
      source: "api",
      scope: "global",
      data: newsCards
    }

    return newsResponse;

  } catch (err: any) {
    // -------------------------------------------------
    // CIRCUIT BREAKER FAILURE COUNT
    // -------------------------------------------------
    const isSchemaMismatch = err.message === "NEWS_SCHEMA_MISMATCH";
    const isNetworkError =
      err.code === "ECONNABORTED" ||
      err.code === "ETIMEDOUT" ||
      err.response?.status >= 500;

    if (isNetworkError || isSchemaMismatch) consecutiveFailures++;

    if (consecutiveFailures >= FAILURE_THRESHOLD) {
      breakerOpenUntil = Date.now() + COOLDOWN_MS;
      logger.error("Circuit breaker opened for News API");
    }

    throw err;
  }
}


function getNewsCacheKey(
  scope: string,
  categories: string[],
  language: string
) {
  return `${NEWS_CACHE_KEY}:${scope}:${language}:${categories.sort().join(",")}`;
}

/**
 * Test utility — resets module-level singleton state
 * between integration test suites to prevent
 * circuit breaker and in-flight map from leaking
 * across workers in CI.
 */
export function __resetNewsModuleState(): void {
  consecutiveFailures = 0;
  breakerOpenUntil = 0;
  inFlight.clear();
}