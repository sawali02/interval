import { sql } from "drizzle-orm";
import type { CategoryId, Engagement, Entity } from "@interval/shared";
import { clusterThreshold, toVectorLiteral } from "../ai/embeddings";
import { queryRows, type DB } from "../db/client";
import { classify, heuristicImportance, popularityFrom } from "../processing/classify";
import { entityKey, mergeEntities } from "../processing/entities";
import { firstSentences, sha1, truncate } from "../processing/text";
import { env } from "../config/env";

export interface ClusterCandidate {
  canonicalUrl: string;
  titleHash: string;
  publishedAt: Date;
  embedding: number[] | null;
  entities: Entity[];
  isDemo: boolean;
}

/**
 * Duplicate detection / event matching. Signals, strongest first:
 *  1. Same canonical URL already ingested from another source (e.g. HN linking a TechCrunch story)
 *  2. Same normalised title hash within the time window
 *  3. Embedding cosine similarity (pgvector HNSW) + bonus for shared specific entities, within ±window
 */
export async function findMatchingCluster(db: DB, c: ClusterCandidate): Promise<string | null> {
  const [byUrl] = await queryRows<{ clusterId: string }>(
    db,
    sql`select cluster_id as "clusterId" from articles
        where canonical_url = ${c.canonicalUrl} and cluster_id is not null and is_demo = ${c.isDemo} limit 1`,
  );
  if (byUrl) return byUrl.clusterId;

  const windowMs = env.CLUSTER_WINDOW_HOURS * 3_600_000;
  const from = new Date(c.publishedAt.getTime() - windowMs).toISOString();
  const to = new Date(c.publishedAt.getTime() + windowMs).toISOString();

  const [byTitle] = await queryRows<{ clusterId: string }>(
    db,
    sql`select cluster_id as "clusterId" from articles
        where title_hash = ${c.titleHash} and cluster_id is not null and is_demo = ${c.isDemo}
          and published_at between ${from}::timestamptz and ${to}::timestamptz limit 1`,
  );
  if (byTitle) return byTitle.clusterId;

  if (!c.embedding) return null;
  const vec = toVectorLiteral(c.embedding);
  const candidates = await queryRows<{ id: string; sim: number; entityKeys: string[] }>(
    db,
    sql`select id, 1 - (embedding <=> ${vec}::vector) as sim, entity_keys as "entityKeys"
        from clusters
        where embedding is not null and is_demo = ${c.isDemo}
          and first_published_at between ${from}::timestamptz and ${to}::timestamptz
        order by embedding <=> ${vec}::vector
        limit 5`,
  );
  const specific = new Set(c.entities.filter((e) => e.type !== "topic").map((e) => entityKey(e.name)));
  const threshold = clusterThreshold();
  let best: { id: string; score: number } | null = null;
  for (const cand of candidates) {
    const shared = (cand.entityKeys ?? []).filter((k) => specific.has(k)).length;
    const score = Number(cand.sim) + Math.min(3, shared) * 0.04;
    // Entity overlap can only rescue near-misses, never unrelated items.
    if (score >= threshold && Number(cand.sim) >= threshold - 0.1 && (!best || score > best.score)) best = { id: cand.id, score };
  }
  return best?.id ?? null;
}

interface MemberRow {
  id: string;
  title: string;
  url: string;
  excerpt: string | null;
  publishedAt: Date | string;
  eventAt: Date | string | null;
  engagement: Engagement | null;
  entities: Entity[] | null;
  sourceId: number;
  sourceName: string;
  sourceWeight: number;
  defaultCategory: CategoryId | null;
}

/** How many member articles (most authoritative first) feed an AI summary. */
export const SUMMARY_SOURCE_COUNT = 3;
/** Excerpt characters per source sent to the LLM. */
export const SUMMARY_EXCERPT_CHARS = 500;
export const SUMMARY_INPUT_VERSION = "v4";

export interface SummarySource {
  articleId: string;
  name: string;
  title: string;
  excerpt: string;
  publishedAt: string;
}

type SummaryMember = Pick<MemberRow, "id" | "title" | "excerpt" | "publishedAt" | "sourceName" | "sourceWeight">;

/**
 * Exactly the source text an AI summary is generated from: the most authoritative members (highest source
 * weight, then earliest), with excerpts trimmed to the prompt budget.
 */
export function summarySources(members: SummaryMember[]): SummarySource[] {
  const publishers = new Set<string>();
  return [...members]
    .sort((a, b) => b.sourceWeight - a.sourceWeight ||
      new Date(a.publishedAt).getTime() - new Date(b.publishedAt).getTime() || a.id.localeCompare(b.id))
    .filter((member) => {
      if (publishers.has(member.sourceName)) return false;
      publishers.add(member.sourceName);
      return true;
    })
    .slice(0, SUMMARY_SOURCE_COUNT)
    .map((m) => ({
      articleId: m.id,
      name: m.sourceName,
      title: m.title,
      excerpt: truncate(m.excerpt ?? "", SUMMARY_EXCERPT_CHARS),
      publishedAt: new Date(m.publishedAt).toISOString(),
    }));
}

/**
 * Fingerprint of the summary inputs. It changes when a more authoritative source joins or when a feed
 * corrects a headline, excerpt or date, but not for engagement changes or extra low-ranked coverage, so
 * unchanged stories are never re-sent to the LLM.
 */
export function summaryInputHash(members: SummaryMember[]): string {
  const inputs = summarySources(members).map((s) => [s.articleId, s.name, s.title, s.excerpt, s.publishedAt.slice(0, 10)]);
  return `${SUMMARY_INPUT_VERSION}:${sha1(JSON.stringify(inputs)).slice(0, 16)}`;
}

export async function loadMembers(db: DB, clusterId: string): Promise<MemberRow[]> {
  return queryRows<MemberRow>(
    db,
    sql`select a.id, a.title, a.url, a.excerpt, a.published_at as "publishedAt", a.event_at as "eventAt", a.engagement, a.entities,
          s.id as "sourceId", s.name as "sourceName", s.weight as "sourceWeight", s.default_category as "defaultCategory"
        from articles a join sources s on s.id = a.source_id
        where a.cluster_id = ${clusterId}::uuid
        order by s.weight desc, a.published_at asc`,
  );
}

function mergeEngagement(list: (Engagement | null)[]): Engagement | null {
  const out: Engagement = {};
  for (const e of list) {
    if (!e) continue;
    if (e.points != null && (out.points == null || e.points > out.points)) {
      out.points = e.points;
      out.hnId = e.hnId;
    }
    if (e.comments != null) out.comments = Math.max(out.comments ?? 0, e.comments);
    if (e.stars != null) out.stars = Math.max(out.stars ?? 0, e.stars);
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Recomputes a cluster's aggregates from its member articles: counts, timestamps, primary article,
 * engagement, entities, embedding centroid and — until AI has processed it — heuristic text fields.
 */
export async function refreshCluster(db: DB, clusterId: string): Promise<void> {
  const members = await loadMembers(db, clusterId);
  if (members.length === 0) {
    await db.execute(sql`delete from clusters where id = ${clusterId}::uuid`);
    return;
  }
  const [state] = await queryRows<{ model: string | null; summaryStatus: string; summaryInputHash: string | null; entities: Entity[] }>(
    db,
    sql`select model, summary_status as "summaryStatus", summary_input_hash as "summaryInputHash", entities from clusters where id = ${clusterId}::uuid`,
  );
  if (!state) return;

  const primary = members[0]!; // highest weight, earliest
  const times = members.map((m) => new Date(m.publishedAt).getTime());
  const sourceCount = new Set(members.map((m) => m.sourceId)).size;
  const engagement = mergeEngagement(members.map((m) => m.engagement));
  const popularity = popularityFrom(engagement);
  const articleEntities = mergeEntities(members.map((m) => m.entities ?? []));
  const aiProcessed = state.model !== null;
  const entities = aiProcessed ? mergeEntities([state.entities, articleEntities]) : articleEntities;
  const inputHash = summaryInputHash(members);
  const needsSummary = state.summaryInputHash !== inputHash;

  const base = sql`
    article_count = ${members.length},
    source_count = ${sourceCount},
    first_published_at = ${new Date(Math.min(...times)).toISOString()}::timestamptz,
    last_published_at = ${new Date(Math.max(...times)).toISOString()}::timestamptz,
    primary_article_id = ${primary.id}::uuid,
    primary_url = ${primary.url},
    primary_source_name = ${primary.sourceName},
    engagement = ${engagement ? JSON.stringify(engagement) : null}::jsonb,
    popularity = ${popularity},
    entities = ${JSON.stringify(entities)}::jsonb,
    entity_keys = array_remove(array[${sql.join(entities.map((e) => sql`${entityKey(e.name)}`).concat(sql`''`), sql`, `)}]::text[], ''),
    embedding = (select avg(embedding) from articles where cluster_id = ${clusterId}::uuid and embedding is not null),
    summary_status = ${needsSummary ? "pending" : state.summaryStatus},
    updated_at = now()`;

  if (aiProcessed) {
    await db.execute(sql`update clusters set ${base} where id = ${clusterId}::uuid`);
  } else {
    const text = members.map((m) => `${m.title}. ${m.excerpt ?? ""}`).join(" ");
    const { category, categories } = classify({
      title: members.map((m) => m.title).join(" | "),
      text,
      entities,
      sourceCategory: primary.defaultCategory,
    });
    const importance = heuristicImportance({
      title: primary.title,
      sourceCount,
      popularity,
      sourceWeight: Math.max(...members.map((m) => m.sourceWeight)),
      entities,
    });
    const bestExcerpt = members.find((m) => m.excerpt && m.excerpt.length > 60)?.excerpt ?? "";
    await db.execute(sql`update clusters set ${base},
        title = ${primary.title},
        summary = ${firstSentences(bestExcerpt, 2, 280)},
        category = ${category},
        categories = ${sql`array[${sql.join(categories.map((c) => sql`${c}`), sql`, `)}]::text[]`},
        importance = ${importance}
      where id = ${clusterId}::uuid`);
  }
}
