import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { closeDb, getDb, queryRows } from "../src/db/client";
import { articles, clusters, ingestionRuns, sources } from "../src/db/schema";
import { runIngestion } from "../src/ingestion/pipeline";
import { setLLMProviderForTesting } from "../src/ai/llm";
import { getStory } from "../src/services/news";
import { feed, fakeLLM, hoursAgo, resetDb, source, startFixtureServer, type FixtureServer } from "./helpers";

let fx: FixtureServer;
beforeAll(async () => {
  fx = await startFixtureServer();
});
afterAll(async () => {
  await fx.close();
  await closeDb();
});
beforeEach(async () => {
  await resetDb();
  setLLMProviderForTesting(null);
});

async function sourceRow(slug: string) {
  const db = await getDb();
  const [row] = await db.select().from(sources).where(eq(sources.slug, slug));
  return row!;
}

describe("source health and transient failures", () => {
  it("records accurate per-source results for ok, empty, 304, retried and failed fetches", async () => {
    fx.route("/ok", feed([{ title: "Kernel 7.0 released with new scheduler", link: "https://news.example/kernel-7", description: "Linux 7.0 is out with a new scheduler and lots of fixes." }]));
    fx.route("/empty", feed([]));
    fx.route(
      "/etag",
      feed([{ title: "Compiler release notes published", link: "https://news.example/compiler", description: "The compiler team published notes for the release." }], { etag: '"v1"' }),
      { status: 304, headers: { etag: '"v1"' } },
    );
    fx.route("/missing", { status: 404, body: "gone" });
    fx.route("/flaky", { status: 500 }, { status: 502 }, feed([{ title: "Flaky source finally answers", link: "https://news.example/flaky" }]));
    fx.route("/limited", { status: 429, headers: { "retry-after": "0" } }, feed([{ title: "Rate limited source recovers", link: "https://news.example/limited" }]));
    fx.route("/down", { status: 503 });
    const catalog = ["ok", "empty", "etag", "missing", "flaky", "limited", "down"].map((s) => source(s, fx.url(`/${s}`)));

    const first = await runIngestion("cli", { catalog });
    const by = Object.fromEntries(first.sourceResults.map((r) => [r.slug, r]));
    expect(by.ok).toMatchObject({ status: "ok", fetched: 1, inserted: 1, attempts: 1 });
    expect(by.empty).toMatchObject({ status: "ok", fetched: 0, inserted: 0, attempts: 1 });
    expect(by.etag).toMatchObject({ status: "ok", fetched: 1, inserted: 1 });
    expect(by.missing).toMatchObject({ status: "error", stage: "fetch", attempts: 1 });
    expect(by.flaky).toMatchObject({ status: "ok", attempts: 3, inserted: 1 });
    expect(by.limited).toMatchObject({ status: "ok", attempts: 2, inserted: 1 });
    expect(by.down).toMatchObject({ status: "error", stage: "fetch", attempts: 3 });
    expect(fx.hits("/missing")).toBe(1); // permanent errors are not retried
    expect(fx.hits("/down")).toBe(3); // 1 + INGEST_RETRIES(2)
    expect(first.sourcesFailed).toBe(2);

    const db = await getDb();
    const [run] = await db.select().from(ingestionRuns);
    expect(run!.status).toBe("partial");
    expect((run!.stats as { sourceResults: unknown[] }).sourceResults).toHaveLength(7);

    expect(await sourceRow("ok")).toMatchObject({ lastStatus: "ok", lastError: null, lastItemCount: 1, consecutiveFailures: 0 });
    expect(await sourceRow("flaky")).toMatchObject({ lastStatus: "ok", lastAttempts: 3 });
    expect(await sourceRow("missing")).toMatchObject({ lastStatus: "error", lastError: "Fetch failed: HTTP 404 Not Found", consecutiveFailures: 1 });
    expect((await sourceRow("down")).lastError).toMatch(/^Fetch failed: HTTP 503 .*gave up after 3 attempts/);

    // Second run: conditional request returns 304; failure streaks grow; a recovered source resets.
    fx.route("/missing", feed([{ title: "Missing feed is back online", link: "https://news.example/back" }]));
    const second = await runIngestion("cli", { catalog });
    const by2 = Object.fromEntries(second.sourceResults.map((r) => [r.slug, r]));
    expect(by2.etag).toMatchObject({ status: "not_modified", fetched: 0 });
    expect(fx.requests.filter((r) => r.path === "/etag").at(-1)!.headers["if-none-match"]).toBe('"v1"');
    expect(await sourceRow("etag")).toMatchObject({ lastStatus: "not_modified", lastError: null, etag: '"v1"' });
    expect(await sourceRow("down")).toMatchObject({ lastStatus: "error", consecutiveFailures: 2 });
    expect(await sourceRow("missing")).toMatchObject({ lastStatus: "ok", consecutiveFailures: 0, lastError: null });
  });

  it("reports storage failures against the source and keeps its ETag so items are refetched", async () => {
    const db = await getDb();
    // Make the database reject one source's item, as a real constraint/IO failure would.
    await db.execute(sql`alter table articles add constraint test_reject check (title not like '%REJECTME%')`);
    try {
      fx.route("/good", feed([{ title: "Good source stores fine today", link: "https://news.example/good" }]));
      fx.route("/bad", feed([{ title: "REJECTME this item cannot be stored", link: "https://news.example/bad" }], { etag: '"bad-v1"' }));
      const stats = await runIngestion("cli", { catalog: [source("good", fx.url("/good")), source("bad", fx.url("/bad"))] });

      const bad = stats.sourceResults.find((r) => r.slug === "bad")!;
      expect(bad).toMatchObject({ status: "error", stage: "store", fetched: 1, inserted: 0 });
      expect(stats.sourcesFailed).toBe(1);
      const row = await sourceRow("bad");
      expect(row.lastStatus).toBe("error");
      expect(row.lastError).toMatch(/^Storage failed: /);
      expect(row.lastError!.length).toBeLessThanOrEqual(500);
      expect(row.etag).toBeNull(); // not advanced: next fetch must return the full feed again
      expect(row.consecutiveFailures).toBe(1);
      expect(await sourceRow("good")).toMatchObject({ lastStatus: "ok" });
      const [run] = await db.select().from(ingestionRuns);
      expect(run!.status).toBe("partial");
    } finally {
      await db.execute(sql`alter table articles drop constraint test_reject`);
    }
  });
});

describe("keeping existing articles and summaries current", () => {
  it("refreshes a corrected feed item and re-summarises only when its text changed", async () => {
    const llm = fakeLLM();
    setLLMProviderForTesting(llm.provider);
    const link = "https://news.example/chip";
    const publishedAt = hoursAgo(5);
    fx.route("/f", feed([{ title: "Chipmaker announces 2nm prcess", link, description: "The company says volume production starts next year.", pubDate: publishedAt }]));
    const catalog = [source("f", fx.url("/f"))];
    await runIngestion("cli", { catalog });
    expect(llm.calls.enrichment).toBe(1);

    // Unchanged feed: nothing is updated and the LLM is not called again.
    const same = await runIngestion("cli", { catalog });
    expect(same.updated).toBe(0);
    expect(llm.calls.enrichment).toBe(1);

    // The publisher fixes a typo, rewrites the excerpt and corrects the timestamp.
    const corrected = hoursAgo(6);
    fx.route("/f", feed([{ title: "Chipmaker announces 2nm process", link: `${link}?utm_source=rss`, description: "Volume production of the 2nm node starts in the second half of next year.", pubDate: corrected }]));
    const fixed = await runIngestion("cli", { catalog });
    expect(fixed.updated).toBe(1);
    expect(fixed.inserted).toBe(0);

    const db = await getDb();
    const [article] = await db.select().from(articles);
    expect(article!.title).toBe("Chipmaker announces 2nm process");
    expect(article!.excerpt).toMatch(/second half of next year/);
    expect(Math.abs(article!.publishedAt.getTime() - corrected.getTime())).toBeLessThan(1000);
    const [cluster] = await db.select().from(clusters);
    expect(Math.abs(cluster!.firstPublishedAt.getTime() - corrected.getTime())).toBeLessThan(1000);
    // The corrected text changed the summary fingerprint, so the story was summarised again.
    expect(llm.calls.enrichment).toBe(2);
    expect(cluster!.title).toBe("AI: Chipmaker announces 2nm process");
    expect(cluster!.summaryStatus).toBe("llm");
  });

  it("updates heuristic text immediately when no LLM is configured", async () => {
    fx.route("/h", feed([{ title: "Database 9 beta ships", link: "https://news.example/db9", description: "The first beta of version nine is available for testing by early adopters." }]));
    const catalog = [source("h", fx.url("/h"))];
    await runIngestion("cli", { catalog });
    fx.route("/h", feed([{ title: "Database 9 ships as stable release", link: "https://news.example/db9", description: "Version nine is now generally available for production use by all customers." }]));
    await runIngestion("cli", { catalog });
    const db = await getDb();
    const [cluster] = await db.select().from(clusters);
    expect(cluster!.title).toBe("Database 9 ships as stable release");
    expect(cluster!.summary).toMatch(/generally available/);

    const llm = fakeLLM();
    setLLMProviderForTesting(llm.provider);
    await runIngestion("cli", { catalog });
    expect(llm.calls.enrichment).toBe(1);
    const detail = await getStory(cluster!.id);
    expect(detail?.summarySource).toBe("llm");
    expect(detail?.summaryArticles?.map((article) => article.url)).toEqual(["https://news.example/db9"]);
    expect(detail?.coverageAnalysis?.comparison).toBeNull();
  });

  it("merges a more authoritative article into the existing story, changes the primary source and re-summarises", async () => {
    const llm = fakeLLM();
    setLLMProviderForTesting(llm.provider);
    const link = "https://vendor.example/blog/new-runtime";
    fx.route("/aggregator", feed([{ title: "New runtime from Vendor looks fast", link, description: "Community discussion of the new runtime release.", pubDate: hoursAgo(3) }]));
    fx.route("/official", feed([]));
    const catalog = [
      source("aggregator", fx.url("/aggregator"), { name: "Aggregator", weight: 0.45 }),
      source("official", fx.url("/official"), { name: "Vendor Blog", weight: 0.95 }),
    ];
    await runIngestion("cli", { catalog });
    expect(llm.calls.enrichment).toBe(1);

    fx.route("/official", feed([{ title: "Introducing the Vendor runtime 1.0", link: `${link}/`, description: "Today we are releasing version 1.0 of the Vendor runtime.", pubDate: hoursAgo(4) }]));
    const stats = await runIngestion("cli", { catalog });
    expect(stats.merged).toBe(1);
    expect(stats.newStories).toBe(0);

    const db = await getDb();
    const all = await db.select().from(clusters);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ sourceCount: 2, articleCount: 2, primarySourceName: "Vendor Blog", summaryStatus: "llm" });
    expect(llm.calls.enrichment).toBe(2);
    expect(all[0]!.title).toBe("AI: Introducing the Vendor runtime 1.0");

    // More low-ranked coverage alone does not trigger another summary.
    fx.route("/aggregator", feed([{ title: "New runtime from Vendor looks fast", link, description: "Community discussion of the new runtime release.", pubDate: hoursAgo(3) }]));
    await runIngestion("cli", { catalog });
    expect(llm.calls.enrichment).toBe(2);
    const rows = await queryRows<{ n: number }>(db, sql`select count(*)::int as n from clusters where summary_status = 'pending'`);
    expect(rows[0]!.n).toBe(0);

    const detail = await getStory(all[0]!.id);
    expect(detail?.summarySource).toBe("llm");
    expect(detail?.summaryArticles?.map((article) => [article.sourceName, article.url])).toEqual([
      ["Vendor Blog", `${link}/`],
      ["Aggregator", link],
    ]);

    expect(detail?.coverageAnalysis).toEqual({
      sourceSummaries: detail?.summaryArticles?.map(({ id }) => ({ articleId: id, summary: expect.any(String) })),
      comparison: "The publishers emphasize different details.",
    });
    for (const source of detail?.coverageAnalysis?.sourceSummaries ?? []) {
      expect(source.summary.split(/\s+/)).toHaveLength(110);
    }

    await db.update(articles).set({ excerpt: "The publisher corrected the release details." })
      .where(eq(articles.url, `${link}/`));
    const stale = await getStory(all[0]!.id);
    expect(stale?.summaryArticles).toBeUndefined();
    expect(stale?.coverageAnalysis).toBeUndefined();
    expect(stale?.articles).toHaveLength(2);
  });
});

describe("source filters", () => {
  it("drops publisher-tagged promos and retroactively removes items stored before the filter existed", async () => {
    const items = [
      { title: "Company announces a new frontier model", link: "https://vendor.example/news/model", categories: ["Product"], description: "The model is available today through the API for all developers.", pubDate: hoursAgo(2) },
      { title: "How Acme uses the API to cut support costs", link: "https://vendor.example/stories/acme", categories: ["Story"], description: "Acme describes how it automated half of its support tickets with the API.", pubDate: hoursAgo(3) },
    ];
    fx.route("/vendor", feed(items, { etag: '"v1"' }), { status: 304, headers: { etag: '"v1"' } });
    await runIngestion("cli", { catalog: [source("vendor", fx.url("/vendor"))] });
    const db = await getDb();
    expect(await db.select().from(clusters)).toHaveLength(2);

    // The catalog gains a filter: the config change resets the ETag, the full feed is fetched (not a 304),
    // and the already-stored case study is removed together with its story.
    fx.route("/vendor", feed(items, { etag: '"v1"' }));
    const stats = await runIngestion("cli", { catalog: [source("vendor", fx.url("/vendor"), { config: { excludeCategories: ["story"] } })] });
    expect(stats.sourceResults[0]).toMatchObject({ status: "ok", fetched: 1 });
    expect(fx.requests.filter((r) => r.path === "/vendor").at(-1)!.headers["if-none-match"]).toBeUndefined();
    expect((await db.select().from(clusters)).map((c) => c.title)).toEqual(["Company announces a new frontier model"]);
    expect(await db.select().from(articles)).toHaveLength(1);
  });
});
