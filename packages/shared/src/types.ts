import type { CategoryId } from "./categories";
import type { RangeKey } from "./time-range";

export type EntityType = "company" | "technology" | "framework" | "product" | "topic" | "person";

export interface Entity {
  name: string;
  type: EntityType;
}

export interface Engagement {
  points?: number;
  comments?: number;
  stars?: number;
  /** Hacker News item id, when the story was discussed there. */
  hnId?: string;
}

/** Whether a payload contains real collected news, demonstration data, or both. */
export type DataMode = "live" | "demo" | "mixed" | "empty";

export type SummarySource = "llm" | "heuristic";

/** A deduplicated real-world development (a cluster of one or more source articles). */
export interface Story {
  id: string;
  title: string;
  summary: string;
  /** LLM-generated "why it matters". Null when no LLM is configured — never fabricated. */
  whyItMatters: string | null;
  /** Factual signal line used when no AI analysis exists (coverage, engagement). */
  signal: string;
  category: CategoryId;
  categories: CategoryId[];
  entities: Entity[];
  /** Earliest publication timestamp across all source articles. */
  publishedAt: string;
  /** Latest publication timestamp across all source articles. */
  updatedAt: string;
  /** When the underlying event happened, if it differs and is known. */
  eventAt: string | null;
  /** When Interval first ingested the story. */
  ingestedAt: string;
  primaryUrl: string;
  primarySource: string;
  sourceCount: number;
  articleCount: number;
  /** 0–100 editorial importance. */
  importance: number;
  /** 0–100 composite ranking score for the requested range. */
  score: number;
  engagement: Engagement | null;
  summarySource: SummarySource;
  isDemo: boolean;
}

export interface ArticleRef {
  id: string;
  title: string;
  url: string;
  sourceName: string;
  sourceSlug: string;
  sourceHomepage: string | null;
  author: string | null;
  excerpt: string | null;
  publishedAt: string;
  ingestedAt: string;
  engagement: Engagement | null;
  discussionUrl: string | null;
  isDemo: boolean;
}

export interface CoverageAnalysis {
  sourceSummaries: { articleId: string; summary: string }[];
  comparison: string | null;
}

export interface StoryDetail extends Story {
  coverageAnalysis?: CoverageAnalysis;
  articles: ArticleRef[];
  /** The stored articles supplied to the model for the current summary, when known. */
  summaryArticles?: ArticleRef[];
  related: Story[];
}

export interface RangeMeta {
  key: RangeKey;
  start: string;
  end: string;
}

/** How complete the stored history is for a requested window. */
export interface CoverageMeta {
  /** Continuous collection began here (first stored live article); null when nothing has been collected. */
  completeFrom: string | null;
  /** True when the window starts before continuous collection, so older days may be incomplete. */
  partial: boolean;
  /** Sources whose history was backfilled far enough to cover the window start. */
  backfilledSources: string[];
}

export interface CoverageInfo {
  collectingSince: string | null;
  backfilled: { source: string; name: string; from: string; to: string; status: "running" | "complete" | "error" }[];
}

export interface ResponseMeta {
  dataMode: DataMode;
  generatedAt: string;
  range?: RangeMeta;
  coverage?: CoverageMeta;
}

export interface HistogramBucket {
  /** Bucket start (ISO). */
  t: string;
  count: number;
}

export interface CategoryCount {
  category: CategoryId;
  count: number;
}

export interface OverviewResponse {
  meta: ResponseMeta;
  stats: {
    developments: number;
    articles: number;
    sources: number;
    highImpact: number;
  };
  categories: CategoryCount[];
  histogram: { bucketMs: number; buckets: HistogramBucket[] };
  featured: Story[];
  latest: Story[];
}

export type StorySort = "top" | "latest" | "coverage";

export interface StoriesResponse {
  meta: ResponseMeta;
  items: Story[];
  total: number;
  nextOffset: number | null;
}

export interface StoryResponse {
  meta: ResponseMeta;
  story: StoryDetail;
}

export interface BriefingTakeaway {
  title: string;
  detail: string;
  category: CategoryId;
  storyIds: string[];
}

export interface Briefing {
  headline: string;
  overview: string;
  takeaways: BriefingTakeaway[];
  generatedBy: SummarySource;
  model: string | null;
  generatedAt: string;
  storyCount: number;
}

export interface BriefingResponse {
  meta: ResponseMeta;
  briefing: Briefing | null;
}

export interface TrendingTopic {
  name: string;
  type: EntityType;
  count: number;
  previousCount: number;
  /** Percentage change vs. the previous window of equal length; null when new. */
  change: number | null;
  categories: CategoryId[];
  /** Counts per sub-interval across the range, oldest first. */
  spark: number[];
  topStoryId: string | null;
}

export interface TrendingResponse {
  meta: ResponseMeta;
  topics: TrendingTopic[];
}

export interface TimelineDay {
  date: string; // YYYY-MM-DD (UTC)
  total: number;
  stories: Story[];
}

export interface TimelineResponse {
  meta: ResponseMeta;
  days: TimelineDay[];
}

export interface SearchTopicHit {
  name: string;
  type: EntityType;
  count: number;
}

export interface SearchResponse {
  meta: ResponseMeta;
  query: string;
  topics: SearchTopicHit[];
  sources: { name: string; slug: string; count: number }[];
  stories: Story[];
  total: number;
}

export type Freshness = "live" | "stale" | "offline" | "demo";

export interface SourceStatus {
  slug: string;
  name: string;
  kind: string;
  homepage: string | null;
  enabled: boolean;
  status: "ok" | "error" | "pending" | "not_modified";
  lastFetchedAt: string | null;
  lastSuccessAt: string | null;
  lastItemCount: number | null;
  error: string | null;
  isDemo: boolean;
  /** Failed runs in a row; at or above the alert threshold the source is reported as failing. */
  consecutiveFailures: number;
  /** Fetch attempts used by the last run (>1 means transient errors were retried). */
  lastAttempts: number | null;
  /** Whether `pnpm backfill` can retrieve this source's history (RSS feeds cannot). */
  supportsBackfill: boolean;
}

/** Operational signals for monitoring and alerting. */
export interface OpsHealth {
  /** ok: recent successful run; stalled: no success for 3× the interval or a run stuck; failing: last runs failed; idle: ingestion disabled. */
  ingestion: "ok" | "stalled" | "failing" | "idle";
  lastRunStatus: string | null;
  lastRunDurationMs: number | null;
  /** Minutes since the last successful run. */
  minutesSinceSuccess: number | null;
  failingSources: string[];
  ai: { calls: number; failures: number; consecutiveFailures: number; lastError: string | null; lastFailureAt: string | null };
}

export interface StatusResponse {
  meta: ResponseMeta;
  freshness: Freshness;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  nextRunAt: string | null;
  running: boolean;
  intervalMinutes: number;
  totals: { stories: number; articles: number; liveStories: number; demoStories: number };
  ai: { provider: string; model: string | null; embeddings: string };
  sources: SourceStatus[];
  coverage: CoverageInfo;
  health: OpsHealth;
}

export interface ApiErrorBody {
  error: { code: string; message: string };
}

// ── Optional accounts ───────────────────────────────────────────────────────

export const NEWSLETTER_FREQUENCIES = ["off", "daily", "weekly"] as const;
export type NewsletterFrequency = (typeof NEWSLETTER_FREQUENCIES)[number];

export interface AccountUser {
  id: string;
  email: string;
  name: string | null;
  newsletter: NewsletterFrequency;
  /** Whether a password is set (otherwise the account signs in by emailed link only). */
  hasPassword: boolean;
  /** Whether the owner has proven the address by opening an emailed link. Emails only go to verified addresses. */
  emailVerified: boolean;
  createdAt: string;
}

export interface MeResponse {
  user: AccountUser | null;
}

/** Response to password sign-up / sign-in and to opening an emailed link. */
export interface AuthResponse {
  user: AccountUser;
  /** True when this request created the account. */
  created?: boolean;
  /** Only in local development without SMTP: the verification link sent after a password sign-up. */
  devLink?: string;
}

/** Passwords: 12–128 characters (shared so the web form and the API agree). */
export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

export interface LoginLinkResponse {
  ok: true;
  /** Only in local development without SMTP: the sign-in link, so it can be opened directly. */
  devLink?: string;
}

export interface SavedStory {
  story: Story;
  savedAt: string;
}

export interface SavedStoriesResponse {
  items: SavedStory[];
}

export interface MySourcesResponse {
  slugs: string[];
}

export interface UserAlert {
  id: string;
  query: string;
  category: CategoryId | null;
  enabled: boolean;
  lastNotifiedAt: string | null;
  lastMatchCount: number;
  createdAt: string;
}

export interface AlertsResponse {
  alerts: UserAlert[];
}
