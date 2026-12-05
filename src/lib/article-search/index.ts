/**
 * Article search module — orchestrates search across multiple sources.
 *
 * This module is the main entry point for article search. It delegates to
 * source-specific clients (arXiv, Hugging Face) and applies caching.
 */

import {
  SEARCHABLE_ARTICLE_SOURCES,
  type Article,
  type ArticleSource,
  type SearchParams,
  type SearchResult,
} from "./types";
import { searchArxiv } from "./arxiv";
import { searchHuggingFace } from "./huggingface";
import { searchSemanticScholar } from "./semantic-scholar";
import { searchBioRxiv } from "./biorxiv";
import { searchPubMed } from "./pubmed";
import { searchPubChem } from "./pubchem";
import { SearchCache } from "./cache";

export {
  ALL_ARTICLE_SOURCES,
  SEARCHABLE_ARTICLE_SOURCES,
  type Article,
  type SearchParams,
  type SearchResult,
  type ArticleSource,
} from "./types";

/** Shared cache instance (15-minute TTL). */
const cache = new SearchCache<Article[]>(15);

/**
 * 整体检索预算（毫秒）。外网数据源可能长时间挂起（429 退避重试、代理超时等），
 * 若等所有源完成，个别慢源会拖垮整个检索。超过该预算就把仍未完成的源标记为超时，
 * 立即用已成功源的结果返回。
 * 25s 是平衡点：PubMed/PubChem 等快速源 1~3s 即可返回，慢源（arXiv 403、
 * HuggingFace 超时、S2 429 退避）最多等到 25s 就被截断，用户最迟 25s 看到结果。
 * 必须小于前端 library-view 的 90s abort 时间，留足网络余量。
 */
const SEARCH_BUDGET_MS = 25_000;

interface SourceOutcome {
  source: ArticleSource;
  articles: Article[];
  error?: string;
}

/** 给单个源的检索套上软超时：超时不 reject 整体，而是产出带 error 的空结果。 */
function withDeadline(
  source: SourceOutcome["source"],
  work: Promise<SourceOutcome>
): Promise<SourceOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({
        source,
        articles: [],
        error: `数据源响应超时（>${SEARCH_BUDGET_MS / 1000}s）`,
      });
    }, SEARCH_BUDGET_MS);
    work.then((outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    });
  });
}

/**
 * Search for articles across configured sources.
 *
 * Results are cached to avoid repeated API requests for the same query.
 */
export async function searchArticles(
  params: SearchParams
): Promise<SearchResult> {
  const sources = params.sources ?? [...SEARCHABLE_ARTICLE_SOURCES];
  const allArticles: Article[] = [];
  const errors: Record<string, string> = {};

  // Run searches concurrently across requested sources
  const tasks = sources.map((source) => withDeadline(source, (async () => {
    // Build cache key per-source; exclude the original `sources` array to
    // avoid redundant entries when sources are specified in different orders.
    const { sources: _ignored, ...restParams } = params;
    const cacheKey = SearchCache.buildKey({ source, ...restParams });
    const cached = cache.get(cacheKey);
    if (cached) {
      return { source, articles: cached };
    }

    try {
      let articles: Article[];
      if (source === "arxiv") {
        articles = await searchArxiv(params);
      } else if (source === "huggingface") {
        articles = await searchHuggingFace(params);
      } else if (source === "semantic-scholar") {
        articles = await searchSemanticScholar(params);
      } else if (source === "biorxiv") {
        articles = await searchBioRxiv(params);
      } else if (source === "pubmed") {
        articles = await searchPubMed(params);
      } else if (source === "pubchem") {
        articles = await searchPubChem(params);
      } else {
        articles = [];
      }
      cache.set(cacheKey, articles);
      return { source, articles };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { source, articles: [], error: msg };
    }
  })()));

  const results = await Promise.all(tasks);

  for (const r of results) {
    allArticles.push(...r.articles);
    if ("error" in r && r.error) {
      errors[r.source] = r.error;
    }
  }

  // 日期范围二次校验：部分数据源（如 Semantic Scholar）只支持年份过滤，
  // 无法精确到日；这里统一再过滤一次，确保返回的文章确实落在用户选择的时间窗内。
  const dateFiltered = filterByDateRange(allArticles, params.dateFrom, params.dateTo);

  const ranked = rankArticlesByKeywords(dateFiltered, params.keywords ?? []);

  return {
    articles: ranked,
    totalCount: ranked.length,
    errors: Object.keys(errors).length > 0 ? errors : undefined,
  };
}

/**
 * 按 dateFrom/dateTo 复核文章日期。
 * - 年份精度（datePrecision=year）只按年份比对；
 * - 精确日期按 YYYY-MM-DD 字符串比对。
 * 无日期或日期无法解析的文章在设置了时间窗时一律排除。
 */
export function filterByDateRange(
  articles: Article[],
  dateFrom?: string,
  dateTo?: string,
): Article[] {
  if (!dateFrom && !dateTo) return articles;
  const from = dateFrom ? dateFrom.slice(0, 10) : undefined;
  const to = dateTo ? dateTo.slice(0, 10) : undefined;
  const fromYear = from ? Number(from.slice(0, 4)) : undefined;
  const toYear = to ? Number(to.slice(0, 4)) : undefined;

  return articles.filter((article) => {
    const raw = article.publishedDate;
    if (!raw) return false;
    if (article.datePrecision === "year") {
      const y = Number(raw.slice(0, 4));
      if (!Number.isFinite(y)) return false;
      if (fromYear !== undefined && y < fromYear) return false;
      if (toYear !== undefined && y > toYear) return false;
      return true;
    }
    const day = raw.slice(0, 10);
    if (from && day < from) return false;
    if (to && day > to) return false;
    return true;
  });
}

/** Very light English stemming so "batteries" matches "battery". */
function stemWord(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && /(?:s|x|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** Lower-case, split on non-alphanumerics, stem; returned as " w1 w2 … " for phrase lookup. */
function normalizeForMatch(text: string): string {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(stemWord);
  return ` ${words.join(" ")} `;
}

/**
 * Relevance score of an article for a keyword list: every keyword phrase found
 * in the title counts 3, in the abstract 1 (case-insensitive, plural-tolerant,
 * whole words). Multi-word keywords also earn partial credit per word so
 * near-matches outrank misses.
 */
export function scoreArticleForKeywords(article: Article, keywords: string[]): number {
  const title = normalizeForMatch(article.title);
  const abstract = normalizeForMatch(article.abstract || "");
  let score = 0;
  for (const raw of keywords) {
    const phrase = normalizeForMatch(raw);
    if (!phrase.trim()) continue;
    if (title.includes(phrase)) score += 3;
    if (abstract.includes(phrase)) score += 1;
    const words = phrase.trim().split(" ").filter((w) => w.length > 2);
    if (words.length > 1) {
      for (const w of words) {
        if (title.includes(` ${w} `)) score += 0.5;
        else if (abstract.includes(` ${w} `)) score += 0.2;
      }
    }
  }
  return score;
}

/**
 * Merge order across sources used to be "all of source A, then all of source
 * B", so an off-topic paper from the first source could outrank an exact match
 * from a later one. Sort by keyword relevance instead; ties keep the original
 * (per-source) order. A no-keyword list (e.g. HF daily papers) is unchanged.
 */
export function rankArticlesByKeywords(articles: Article[], keywords: string[]): Article[] {
  if (keywords.every((k) => !k.trim())) return articles;
  return articles
    .map((article, index) => ({ article, index, score: scoreArticleForKeywords(article, keywords) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((x) => x.article);
}

/**
 * Find articles related to a given article by keyword overlap.
 *
 * This is a lightweight content-similarity approach: it extracts significant
 * words from the title and searches for them across the configured sources.
 */
export async function findRelatedArticles(
  article: Article,
  maxResults = 3
): Promise<Article[]> {
  // Extract significant words from the title (skip very short words)
  const stopWords = new Set([
    "a", "an", "the", "and", "or", "for", "of", "in", "on", "to", "with",
    "is", "are", "was", "were", "by", "from", "at", "as", "its", "this",
    "that", "it", "be", "has", "have", "had", "not", "but", "can", "will",
  ]);
  const words = article.title
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .split(/\s+/)
    .filter((w) => w.length > 3 && !stopWords.has(w));

  // Use up to 3 most significant words as keywords
  const keywords = words.slice(0, 3);
  if (keywords.length === 0) return [];

  const result = await searchArticles({
    keywords,
    maxResults: maxResults + 5, // fetch extra to filter out the source article
  });

  return result.articles
    .filter((a) => a.id !== article.id)
    .slice(0, maxResults);
}
