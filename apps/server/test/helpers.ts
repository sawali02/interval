import http from "node:http";
import type { AddressInfo } from "node:net";
import { sql } from "drizzle-orm";
import { getDb, runMigrations } from "../src/db/client";
import type { GenerateRequest, LLMProvider } from "../src/ai/llm";
import { ENRICHMENT_SYSTEM } from "../src/ai/prompts";
import type { SourceDefinition } from "../src/sources/catalog";
import { invalidateDataModeCache } from "../src/services/data-mode";
import { invalidateCoverageCache } from "../src/services/coverage";

// ── Database ────────────────────────────────────────────────────────────────
let migrated = false;

/** Migrates the in-memory database once per test file, then empties every table. */
export async function resetDb() {
  if (!migrated) {
    await runMigrations();
    migrated = true;
  }
  const db = await getDb();
  await db.execute(
    sql`truncate table articles, clusters, sources, briefings, ingestion_runs, job_locks, backfill_state, accounts, login_tokens, sessions, saved_stories, user_sources, alerts restart identity cascade`,
  );
  invalidateDataModeCache();
  invalidateCoverageCache();
  return db;
}

// ── Fixture HTTP server ─────────────────────────────────────────────────────
export interface FixtureResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}
type Handler = FixtureResponse | ((req: http.IncomingMessage, url: URL) => FixtureResponse);

/**
 * Local HTTP server standing in for feeds and APIs. Each path has a handler (a fixed response, or a
 * function of the request); a list of handlers is consumed one per request (the last one repeats).
 */
export async function startFixtureServer() {
  const routes = new Map<string, Handler[]>();
  const hits = new Map<string, number>();
  const requests: { path: string; url: URL; headers: http.IncomingHttpHeaders }[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture");
    const n = hits.get(url.pathname) ?? 0;
    hits.set(url.pathname, n + 1);
    requests.push({ path: url.pathname, url, headers: req.headers });
    const list = routes.get(url.pathname);
    if (!list) {
      res.writeHead(404).end("not found");
      return;
    }
    const h = list[Math.min(n, list.length - 1)]!;
    const r = typeof h === "function" ? h(req, url) : h;
    res.writeHead(r.status ?? 200, r.headers ?? { "content-type": "application/rss+xml" });
    res.end(r.body ?? "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: (path: string) => `${base}${path}`,
    route(path: string, ...handlers: Handler[]) {
      routes.set(path, handlers);
      hits.set(path, 0);
    },
    hits: (path: string) => hits.get(path) ?? 0,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
export type FixtureServer = Awaited<ReturnType<typeof startFixtureServer>>;

export interface FeedItem {
  title: string;
  link: string;
  description?: string;
  pubDate?: Date;
  guid?: string;
  categories?: string[];
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Builds an RSS 2.0 document. */
export function rss(items: FeedItem[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Fixture</title><link>https://fixture.example</link><description>Fixture feed</description>
${items
  .map(
    (i) => `<item><title>${esc(i.title)}</title><link>${esc(i.link)}</link><guid>${esc(i.guid ?? i.link)}</guid>${
      i.description ? `<description>${esc(i.description)}</description>` : ""
    }${(i.categories ?? []).map((c) => `<category>${esc(c)}</category>`).join("")}<pubDate>${(i.pubDate ?? new Date()).toUTCString()}</pubDate></item>`,
  )
  .join("\n")}
</channel></rss>`;
}

export const feed = (items: FeedItem[], headers: Record<string, string> = {}): FixtureResponse => ({
  status: 200,
  headers: { "content-type": "application/rss+xml", ...headers },
  body: rss(items),
});

export function source(slug: string, url: string, extra: Partial<SourceDefinition> = {}): SourceDefinition {
  return { slug, name: extra.name ?? `Fixture ${slug}`, kind: "rss", url, homepage: "https://fixture.example", weight: 0.7, defaultCategory: "software", ...extra };
}

export const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);

// ── Fake LLM ────────────────────────────────────────────────────────────────
/**
 * Deterministic stand-in for an LLM provider. Answers enrichment prompts (one entry per <story>) and
 * briefing prompts, and records every call so tests can assert when the LLM is (not) used.
 */
export function fakeLLM() {
  const publisherSummary = Array.from({ length: 22 }, () => "The publisher reports a release.").join(" ");
  const calls = { enrichment: 0, briefing: 0, enrichedIds: [] as string[], briefingPrompts: [] as string[] };
  const provider: LLMProvider = {
    name: "fake",
    model: "fake-model",
    async generate<T>(req: GenerateRequest<T>): Promise<T> {
      if (req.system === ENRICHMENT_SYSTEM) {
        calls.enrichment++;
        const stories = [...req.prompt.matchAll(/<story id="([^"]+)">\n([\s\S]*?)<\/story>/g)].map((match) => ({
          id: match[1]!,
          title: match[2]!.match(/^\s+- \[[^\]]+\] ([^\n]+)/m)?.[1] ?? "",
          articleIds: [...match[2]!.matchAll(/^    Article ID: ([\w-]+)$/gm)].map((source) => source[1]!),
        }));
        calls.enrichedIds.push(...stories.map((s) => s.id));
        return {
          stories: stories.map((s) => ({
            id: s.id,
            title: `AI: ${s.title}`.slice(0, 120),
            summary: `Summary of ${s.title}`,
            sourceSummaries: s.articleIds.map((articleId) => ({ articleId, summary: publisherSummary })),
            comparison: s.articleIds.length > 1 ? "The publishers emphasize different details." : null,
            whyItMatters: `Why ${s.title} matters`,
            category: "software",
            secondaryCategories: [],
            importance: 6,
            entities: [],
            eventDate: null,
          })),
        } as T;
      }
      calls.briefing++;
      calls.briefingPrompts.push(req.prompt);
      const stories = [...req.prompt.matchAll(/<story id="([^"]+)"[^>]*>\n([^\n]+)/g)].map((m) => ({ id: m[1]!, title: m[2]! }));
      return {
        headline: `Briefing led by ${stories[0]?.title ?? "nothing"}`,
        overview: `Covers ${stories.length} stories.`,
        takeaways: stories.slice(0, 4).map((s) => ({ title: s.title.slice(0, 60), detail: `Detail for ${s.title}`, category: "software", storyIds: [s.id] })),
      } as T;
    },
  };
  return { provider, calls };
}
