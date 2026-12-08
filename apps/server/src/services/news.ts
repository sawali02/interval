import { sql, type SQL } from "drizzle-orm";
import {
  bucketSizeMs,
  type ArticleRef,
  type CategoryCount,
  type CoverageAnalysis,
  type CategoryId,
  type Engagement,
  type EntityType,
  type OverviewResponse,
  type SearchResponse,
  type Story,
  type StoryDetail,
  type StorySort,
  type TimelineDay,
  type TrendingTopic,
} from "@interval/shared";
import { getDb, queryRows } from "../db/client";
import { summaryInputHash, summarySources } from "../ingestion/cluster";
import { entityKey } from "../processing/entities";
import { visibilityFilter } from "./data-mode";
import { STORY_COLUMNS, diversify, inWindow, scoreExpr, toStory, type StoryRow, type TimeWindow } from "./story-query";

export interface StoryFilters {
  window: TimeWindow;
  category?: CategoryId;
  topic?: string;
  q?: string;
  /** Only stories covered by at least one of these source slugs ("My sources"). */
  sources?: string[];
  sort: StorySort;
  limit: number;
  offset: number;
}

export function searchPredicate(q: string): SQL {
  const like = `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
  return sql`(
    c.search_vector @@ websearch_to_tsquery('english', ${q})
    or c.title ilike ${like}
    or ${entityKey(q)} = any(c.entity_keys)
    or c.primary_source_name ilike ${like}
  )`;
}

/** Stories with at least one article from the given sources. An empty list matches nothing. */
export function sourcesPredicate(slugs: string[]): SQL {
  if (slugs.length === 0) return sql`false`;
  return sql`exists (select 1 from articles a join sources s on s.id = a.source_id
    where a.cluster_id = c.id and s.slug in (${sql.join(slugs.map((x) => sql`${x}`), sql`, `)}))`;
}

async function buildWhere(f: Omit<StoryFilters, "sort" | "limit" | "offset">): Promise<SQL> {
  const parts: SQL[] = [inWindow(f.window), await visibilityFilter()];
  if (f.category) parts.push(sql`c.category = ${f.category}`);
  if (f.topic) parts.push(sql`${entityKey(f.topic)} = any(c.entity_keys)`);
  if (f.q) parts.push(searchPredicate(f.q));
  if (f.sources) parts.push(sourcesPredicate(f.sources));
  return sql.join(parts, sql` and `);
}

export async function listStories(f: StoryFilters): Promise<{ items: Story[]; total: number }> {
  const db = await getDb();
  const where = await buildWhere(f);
  const score = scoreExpr(f.window);
  const relevance = f.q ? sql`ts_rank(c.search_vector, websearch_to_tsquery('english', ${f.q}))` : sql`0`;
  const order =
    f.sort === "latest"
      ? sql`c.first_published_at desc`
      : f.sort === "coverage"
        ? sql`c.source_count desc, score desc`
        : f.q
          ? sql`(${score} + 40 * ${relevance}) desc`
          : sql`score desc`;

  const [rows, totalRows] = await Promise.all([
    queryRows<StoryRow>(
      db,
      sql`select ${STORY_COLUMNS}, ${score} as score from clusters c where ${where} order by ${order}, c.id limit ${f.limit} offset ${f.offset}`,
    ),
    queryRows<{ total: number }>(db, sql`select count(*)::int as total from clusters c where ${where}`),
  ]);
  return { items: rows.map(toStory), total: totalRows[0]?.total ?? 0 };
}

export async function getStory(id: string): Promise<StoryDetail | null> {
  const db = await getDb();
  const now = new Date();
  const window = { start: new Date(now.getTime() - 90 * 86_400_000), end: now };
  // Same DEMO_DATA visibility rule as lists and search: a hidden demo story is not reachable by ID either.
  const visible = await visibilityFilter();
  const [row] = await queryRows<StoryRow & { summaryInputHash: string | null; summaryModel: string | null; coverageAnalysis: CoverageAnalysis | null }>(
    db,
    sql`select ${STORY_COLUMNS}, ${scoreExpr(window)} as score,
          c.summary_input_hash as "summaryInputHash", c.model as "summaryModel", c.coverage_analysis as "coverageAnalysis"
        from clusters c where c.id = ${id}::uuid and ${visible}`,
  );
  if (!row) return null;

  const articleRows = await queryRows<{
    id: string;
    title: string;
    url: string;
    excerpt: string | null;
    author: string | null;
    publishedAt: Date | string;
    ingestedAt: Date | string;
    engagement: Engagement | null;
    discussionUrl: string | null;
    isDemo: boolean;
    sourceName: string;
    sourceSlug: string;
    sourceHomepage: string | null;
    sourceWeight: number;
  }>(
    db,
    sql`select a.id, a.title, a.url, a.excerpt, a.author, a.published_at as "publishedAt", a.ingested_at as "ingestedAt",
          a.engagement, a.discussion_url as "discussionUrl", a.is_demo as "isDemo",
          s.name as "sourceName", s.slug as "sourceSlug", s.homepage as "sourceHomepage", s.weight as "sourceWeight"
        from articles a join sources s on s.id = a.source_id
        where a.cluster_id = ${id}::uuid
        order by s.weight desc, a.published_at asc`,
  );
  const articles: ArticleRef[] = articleRows.map(({ sourceWeight: _, ...a }) => ({
    ...a,
    publishedAt: new Date(a.publishedAt).toISOString(),
    ingestedAt: new Date(a.ingestedAt).toISOString(),
  }));
  const story = toStory(row);
  if (row.summaryModel) story.summarySource = "llm";
  const summaryArticles = row.summaryModel && row.summaryInputHash === summaryInputHash(articleRows)
    ? summarySources(articleRows).flatMap(({ articleId }) => articles.filter((article) => article.id === articleId))
    : undefined;

  // Related: semantic neighbours nearby in time, falling back to shared entities.
  const related = await queryRows<StoryRow>(
    db,
    sql`select ${STORY_COLUMNS}, ${scoreExpr(window)} as score
        from clusters c, (select embedding, entity_keys, first_published_at from clusters where id = ${id}::uuid) self
        where c.id <> ${id}::uuid and ${visible}
          and c.first_published_at between self.first_published_at - interval '21 days' and self.first_published_at + interval '21 days'
          and (c.entity_keys && self.entity_keys or (self.embedding is not null and c.embedding is not null))
        order by
          (case when self.embedding is not null and c.embedding is not null then 1 - (c.embedding <=> self.embedding) else 0 end)
          + 0.15 * cardinality(array(select unnest(c.entity_keys) intersect select unnest(self.entity_keys))) desc
        limit 4`,
  );

  const coverageAnalysis = summaryArticles?.length ? row.coverageAnalysis ?? undefined : undefined;
  return { ...story, articles, summaryArticles, coverageAnalysis, related: related.map(toStory) };
}

export async function getOverview(window: TimeWindow): Promise<Omit<OverviewResponse, "meta">> {
  const db = await getDb();
  const visible = await visibilityFilter();
  const where = sql`${inWindow(window)} and ${visible}`;
  const bucketMs = bucketSizeMs(window);
  const bucketSec = bucketMs / 1000;
  const startEpoch = Math.floor(window.start.getTime() / 1000);

  const [stats, cats, hist, top, latest] = await Promise.all([
    queryRows<{ developments: number; articles: number; sources: number; highImpact: number }>(
      db,
      sql`select count(*)::int as developments,
                 coalesce(sum(c.article_count), 0)::int as articles,
                 (select count(distinct a.source_id)::int from articles a join clusters c on c.id = a.cluster_id where ${where}) as sources,
                 count(*) filter (where c.importance >= 0.6 or c.source_count >= 3)::int as "highImpact"
          from clusters c where ${where}`,
    ),
    queryRows<CategoryCount>(
      db,
      sql`select c.category, count(*)::int as count from clusters c where ${where} group by c.category order by count desc`,
    ),
    queryRows<{ b: number; count: number }>(
      db,
      sql`select floor((extract(epoch from c.first_published_at) - ${startEpoch}) / ${bucketSec})::int as b, count(*)::int as count
          from clusters c where ${where} group by b order by b`,
    ),
    queryRows<StoryRow>(
      db,
      sql`select ${STORY_COLUMNS}, ${scoreExpr(window)} as score from clusters c where ${where} order by score desc limit 40`,
    ),
    queryRows<StoryRow>(
      db,
      sql`select ${STORY_COLUMNS}, ${scoreExpr(window)} as score from clusters c where ${where}
          order by c.first_published_at desc limit 16`,
    ),
  ]);

  const bucketCount = Math.max(1, Math.ceil((window.end.getTime() - window.start.getTime()) / bucketMs));
  const counts = new Map(hist.map((h) => [h.b, h.count]));
  const buckets = Array.from({ length: bucketCount }, (_, i) => ({
    t: new Date(window.start.getTime() + i * bucketMs).toISOString(),
    count: counts.get(i) ?? 0,
  }));

  return {
    stats: stats[0] ?? { developments: 0, articles: 0, sources: 0, highImpact: 0 },
    categories: cats,
    histogram: { bucketMs, buckets },
    featured: diversify(top.map(toStory), 7, 2),
    latest: latest.map(toStory),
  };
}

export async function getTrending(window: TimeWindow, limit = 16): Promise<TrendingTopic[]> {
  const db = await getDb();
  const visible = await visibilityFilter();
  const duration = window.end.getTime() - window.start.getTime();
  const prevStart = new Date(window.start.getTime() - duration).toISOString();
  const start = window.start.toISOString();
  const end = window.end.toISOString();

  const rows = await queryRows<{
    key: string;
    name: string;
    type: EntityType;
    count: number;
    prev: number;
    categories: CategoryId[] | null;
  }>(
    db,
    sql`select lower(e->>'name') as key, max(e->>'name') as name, max(e->>'type') as type,
          count(*) filter (where c.first_published_at >= ${start}::timestamptz)::int as count,
          count(*) filter (where c.first_published_at < ${start}::timestamptz)::int as prev,
          array_agg(distinct c.category) filter (where c.first_published_at >= ${start}::timestamptz) as categories
        from clusters c cross join lateral jsonb_array_elements(c.entities) e
        where c.first_published_at >= ${prevStart}::timestamptz and c.first_published_at <= ${end}::timestamptz and ${visible}
        group by lower(e->>'name')
        having count(*) filter (where c.first_published_at >= ${start}::timestamptz) >= 2
        order by count desc
        limit 60`,
  );
  if (rows.length === 0) return [];

  const ranked = rows
    .map((r) => {
      const change = r.prev > 0 ? ((r.count - r.prev) / r.prev) * 100 : null;
      const growth = change == null ? 0.6 : Math.max(-0.5, Math.min(2, change / 100));
      return { ...r, change, trend: r.count * (1 + growth * 0.35) };
    })
    .sort((a, b) => b.trend - a.trend)
    .slice(0, limit);

  const keys = ranked.map((r) => r.key);
  const sparkBuckets = 12;
  const bucketSec = duration / 1000 / sparkBuckets;
  const startEpoch = window.start.getTime() / 1000;
  const keyList = sql.join(keys.map((k) => sql`${k}`), sql`, `);

  const [spark, tops] = await Promise.all([
    queryRows<{ key: string; b: number; count: number }>(
      db,
      sql`select lower(e->>'name') as key,
            least(${sparkBuckets - 1}, floor((extract(epoch from c.first_published_at) - ${startEpoch}) / ${bucketSec}))::int as b,
            count(*)::int as count
          from clusters c cross join lateral jsonb_array_elements(c.entities) e
          where ${inWindow(window)} and ${visible} and lower(e->>'name') in (${keyList})
          group by 1, 2`,
    ),
    queryRows<{ key: string; id: string }>(
      db,
      sql`select distinct on (lower(e->>'name')) lower(e->>'name') as key, c.id
          from clusters c cross join lateral jsonb_array_elements(c.entities) e
          where ${inWindow(window)} and ${visible} and lower(e->>'name') in (${keyList})
          order by lower(e->>'name'), c.importance desc, c.source_count desc`,
    ),
  ]);

  const sparkMap = new Map<string, number[]>();
  for (const s of spark) {
    const arr = sparkMap.get(s.key) ?? new Array<number>(sparkBuckets).fill(0);
    if (s.b >= 0) arr[s.b] = s.count;
    sparkMap.set(s.key, arr);
  }
  const topMap = new Map(tops.map((t) => [t.key, t.id]));

  return ranked.map((r) => ({
    name: r.name,
    type: r.type,
    count: r.count,
    previousCount: r.prev,
    change: r.change == null ? null : Math.round(r.change),
    categories: (r.categories ?? []).filter(Boolean),
    spark: sparkMap.get(r.key) ?? new Array<number>(sparkBuckets).fill(0),
    topStoryId: topMap.get(r.key) ?? null,
  }));
}

export async function getTimeline(window: TimeWindow): Promise<TimelineDay[]> {
  const db = await getDb();
  const visible = await visibilityFilter();
  const days = (window.end.getTime() - window.start.getTime()) / 86_400_000;
  const perDay = days <= 1.5 ? 12 : days <= 7 ? 5 : days <= 14 ? 4 : days <= 30 ? 3 : 2;
  const where = sql`${inWindow(window)} and ${visible}`;

  const [rows, totals] = await Promise.all([
    queryRows<StoryRow & { day: string }>(
      db,
      sql`select * from (
            select ${STORY_COLUMNS}, ${scoreExpr(window)} as score,
              to_char(c.first_published_at at time zone 'UTC', 'YYYY-MM-DD') as day,
              row_number() over (
                partition by to_char(c.first_published_at at time zone 'UTC', 'YYYY-MM-DD')
                order by c.importance desc, c.source_count desc, c.popularity desc
              ) as rn
            from clusters c where ${where}
          ) ranked where rn <= ${perDay}
          order by day desc, rn asc`,
    ),
    queryRows<{ day: string; total: number }>(
      db,
      sql`select to_char(c.first_published_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as total
          from clusters c where ${where} group by 1`,
    ),
  ]);

  const totalMap = new Map(totals.map((t) => [t.day, t.total]));
  const byDay = new Map<string, Story[]>();
  for (const r of rows) {
    const list = byDay.get(r.day) ?? [];
    list.push(toStory(r));
    byDay.set(r.day, list);
  }
  return [...byDay.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([date, stories]) => ({ date, total: totalMap.get(date) ?? stories.length, stories }));
}

export async function search(q: string, window: TimeWindow, limit = 20): Promise<Omit<SearchResponse, "meta">> {
  const db = await getDb();
  const visible = await visibilityFilter();
  const prefix = `${q.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
  const contains = `%${q.toLowerCase().replace(/[%_\\]/g, (m) => `\\${m}`)}%`;

  const [topics, sources, stories] = await Promise.all([
    queryRows<{ name: string; type: EntityType; count: number }>(
      db,
      sql`select max(e->>'name') as name, max(e->>'type') as type, count(*)::int as count
          from clusters c cross join lateral jsonb_array_elements(c.entities) e
          where ${inWindow(window)} and ${visible} and lower(e->>'name') like ${contains}
          group by lower(e->>'name')
          order by (lower(max(e->>'name')) like ${prefix}) desc, count desc
          limit 8`,
    ),
    queryRows<{ name: string; slug: string; count: number }>(
      db,
      sql`select s.name, s.slug, count(distinct a.cluster_id)::int as count
          from sources s join articles a on a.source_id = s.id join clusters c on c.id = a.cluster_id
          where (lower(s.name) like ${contains} or s.slug like ${contains}) and ${inWindow(window)} and ${visible}
          group by s.name, s.slug order by count desc limit 5`,
    ),
    listStories({ window, q, sort: "top", limit, offset: 0 }),
  ]);
  return { query: q, topics, sources, stories: stories.items, total: stories.total };
}
