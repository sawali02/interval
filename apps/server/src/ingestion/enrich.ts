import { sql } from "drizzle-orm";
import { isCategoryId, type CategoryId, type CoverageAnalysis, type Entity, type EntityType } from "@interval/shared";
import { env } from "../config/env";
import { getLLM, LLMError } from "../ai/llm";
import { ENRICHMENT_SYSTEM, EnrichmentBatchSchema, buildEnrichmentPrompt, type EnrichmentInput } from "../ai/prompts";
import { queryRows, type DB } from "../db/client";
import { logger } from "../lib/logger";
import { canonicalEntity, entityKey, mergeEntities } from "../processing/entities";
import { truncate } from "../processing/text";
import { loadMembers, SUMMARY_INPUT_VERSION, summaryInputHash, summarySources } from "./cluster";

const ENTITY_TYPES = new Set(["company", "technology", "framework", "product", "topic", "person"]);

export interface EnrichStats {
  enriched: number;
  heuristic: number;
  failed: number;
  llmCalls: number;
}

function clampWords(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/);
  return words.length <= maxWords ? text.trim() : `${words.slice(0, maxWords).join(" ").replace(/[,;:]$/, "")}…`;
}

/**
 * Generates AI summaries / categories / importance for clusters whose input changed.
 * Summaries are cached per cluster by an input fingerprint, so unchanged stories never hit the LLM twice.
 */
export async function enrichPending(db: DB): Promise<EnrichStats> {
  const stats: EnrichStats = { enriched: 0, heuristic: 0, failed: 0, llmCalls: 0 };
  const llm = getLLM();

  const pending = await queryRows<{ id: string }>(
    db,
    sql`select id from clusters where is_demo = false and ${llm
      ? sql`(summary_status in ('pending', 'heuristic')
          or (summary_status = 'llm' and coalesce(summary_input_hash, '') not like ${SUMMARY_INPUT_VERSION + ":%"}))`
      : sql`summary_status = 'pending' and model is null`}
        order by (summary_status = 'pending') desc,
          (importance + popularity + least(source_count, 5) * 0.1) desc, first_published_at desc
        limit ${llm ? env.LLM_MAX_STORIES_PER_RUN : 5000}`,
  );
  if (pending.length === 0) return stats;

  if (!llm) {
    // Heuristic fields are already maintained by refreshCluster; just record the fingerprint.
    for (const { id } of pending) {
      const members = await loadMembers(db, id);
      await db.execute(
        sql`update clusters set summary_status = 'heuristic', summary_input_hash = ${summaryInputHash(members)} where id = ${id}::uuid`,
      );
      stats.heuristic++;
    }
    return stats;
  }

  for (let i = 0; i < pending.length; i += env.LLM_BATCH_SIZE) {
    const batch = pending.slice(i, i + env.LLM_BATCH_SIZE);
    const inputs: (EnrichmentInput & { hash: string; articleEntities: Entity[] })[] = [];
    for (const { id } of batch) {
      const members = await loadMembers(db, id);
      if (members.length === 0) continue;
      const e = members.find((m) => m.engagement?.points)?.engagement;
      inputs.push({
        id,
        hash: summaryInputHash(members),
        articleEntities: mergeEntities(members.map((m) => m.entities ?? [])),
        // Same selection the fingerprint is computed from, so the cache key always matches the prompt.
        sources: summarySources(members),
        engagement: e ? `${e.points} points, ${e.comments ?? 0} comments on Hacker News; ${members.length} articles from ${new Set(members.map((m) => m.sourceId)).size} sources` : undefined,
      });
    }
    if (inputs.length === 0) continue;

    try {
      stats.llmCalls++;
      const out = await llm.generate({
        system: ENRICHMENT_SYSTEM,
        prompt: buildEnrichmentPrompt(inputs),
        schema: EnrichmentBatchSchema,
        maxTokens: 1200 * inputs.length + 500,
      });
      const byId = new Map(out.stories.map((s) => [s.id, s]));
      for (const input of inputs) {
        const r = byId.get(input.id);
        if (!r || !r.title.trim() || !r.summary.trim()) {
          stats.failed++;
          continue;
        }
        const summaries = new Map(r.sourceSummaries.map((source) => [source.articleId, source.summary.trim()]));
        const coverage: CoverageAnalysis = {
          sourceSummaries: input.sources.map(({ articleId }) => ({
            articleId,
            summary: clampWords(summaries.get(articleId) ?? "", 170),
          })),
          comparison: input.sources.length > 1 ? clampWords(r.comparison ?? "", 170) : null,
        };
        if (coverage.sourceSummaries.some((source) => !source.summary) ||
            (input.sources.length > 1 && !coverage.comparison)) {
          stats.failed++;
          continue;
        }
        const category: CategoryId = isCategoryId(r.category) ? r.category : "software";
        const categories = [category, ...r.secondaryCategories.filter((c): c is CategoryId => isCategoryId(c) && c !== category)].slice(0, 3);
        const entities = mergeEntities(
          [r.entities.filter((x) => x.name.trim()).map((x) => canonicalEntity({ name: x.name, type: ENTITY_TYPES.has(x.type) ? (x.type as EntityType) : "topic" })), input.articleEntities],
          12,
        );
        const keys = entities.map((e) => sql`${entityKey(e.name)}`);
        const eventAt = r.eventDate && /^\d{4}-\d{2}-\d{2}/.test(r.eventDate) ? new Date(`${r.eventDate.slice(0, 10)}T12:00:00Z`) : null;
        const importance = Math.max(0.05, Math.min(1, Number(r.importance) / 10));
        await db.execute(sql`update clusters set
            title = ${truncate(r.title.trim().replace(/\.$/, ""), 140)},
            summary = ${clampWords(r.summary, 60)},
            coverage_analysis = ${JSON.stringify(coverage)}::jsonb,
            why_it_matters = ${r.whyItMatters.trim() ? clampWords(r.whyItMatters, 40) : null},
            category = ${category},
            categories = array[${sql.join(categories.map((c) => sql`${c}`), sql`, `)}]::text[],
            importance = ${importance},
            entities = ${JSON.stringify(entities)}::jsonb,
            entity_keys = array_remove(array[${sql.join(keys.concat(sql`''`), sql`, `)}]::text[], ''),
            event_at = ${eventAt && !Number.isNaN(eventAt.getTime()) ? eventAt.toISOString() : null}::timestamptz,
            summary_status = 'llm',
            summary_input_hash = ${input.hash},
            summarized_at = now(),
            model = ${llm.model},
            updated_at = now()
          where id = ${input.id}::uuid`);
        stats.enriched++;
      }
    } catch (err) {
      stats.failed += inputs.length;
      const retryable = err instanceof LLMError ? err.retryable : true;
      logger.warn(`AI enrichment batch failed (${retryable ? "will retry next run" : "not retryable"})`, err);
      if (!retryable) {
        // Configuration problem (bad key / model): fall back to heuristics so stories still appear complete.
        for (const input of inputs)
          await db.execute(
            sql`update clusters set
                  summary_status = 'failed',
                  summary_input_hash = case when model is null then ${input.hash} else summary_input_hash end
                where id = ${input.id}::uuid`,
          );
        break;
      }
    }
  }
  return stats;
}
