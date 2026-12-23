/**
 * Types for the article search and summary module.
 */

/**
 * Data sources for article search.
 *
 * 2026-12-17: huggingface / biorxiv restored after confirming the endpoints
 * are reachable from inside the API container (HF 1.8s, bioRxiv 4.8s, both
 * 200) — the earlier "unreachable" verdict came from the host's HTTP proxy.
 * Request timeouts were raised to 30s and the aggregate budget to 36s so a
 * slow source is not cut off. pubchem stays out of the search UI: it is a
 * compound database, not a paper index (keyword searches return 404 / 0
 * papers), but remains available for historical articles below.
 */
export const SEARCHABLE_ARTICLE_SOURCES = [
  "arxiv",
  "semantic-scholar",
  "pubmed",
  "huggingface",
  "biorxiv",
] as const;

/** All sources including removed-but-historical ones and local uploads, so
 * previously saved articles still parse. Removed sources stay out of the
 * searchable UI list above. */
export const ALL_ARTICLE_SOURCES = [
  ...SEARCHABLE_ARTICLE_SOURCES,
  "pubchem",
  "local",
] as const;

export type SearchableArticleSource = typeof SEARCHABLE_ARTICLE_SOURCES[number];
export type ArticleSource = typeof ALL_ARTICLE_SOURCES[number];

/** A single article returned from search. */
export interface Article {
  /** Unique identifier (e.g. arXiv ID or HF paper ID). */
  id: string;
  /** Article title. */
  title: string;
  /** List of author names. */
  authors: string[];
  /** Abstract / summary text. */
  abstract: string;
  /** URL to the article page. */
  url: string;
  /** PDF link if available. */
  pdfUrl?: string;
  /** Publication or submission date (ISO 8601). */
  publishedDate: string;
  /** 日期精度：day=确切到日；year=仅能确定到年份（如 Semantic Scholar 只返回 year）。缺省视为 day。 */
  datePrecision?: "day" | "year";
  /** Data source. */
  source: ArticleSource;
  /** Upvote count (from HuggingFace). */
  upvotes?: number;
  /** Relevance score from scoring system. */
  score?: number;
}

/** Parameters for searching articles. */
export interface SearchParams {
  /** Keywords to search for. */
  keywords: string[];
  /** Maximum number of results to return per source. */
  maxResults?: number;
  /** Only return articles published after this date (ISO 8601). */
  dateFrom?: string;
  /** Only return articles published before this date (ISO 8601). */
  dateTo?: string;
  /** Which sources to search. Defaults to all. */
  sources?: ArticleSource[];
}

/** Result of a search operation. */
export interface SearchResult {
  /** The articles found. */
  articles: Article[];
  /** Total count across all sources. */
  totalCount: number;
  /** Any errors encountered per source. */
  errors?: Partial<Record<ArticleSource, string>>;
}
