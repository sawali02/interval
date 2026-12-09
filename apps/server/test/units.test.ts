import { describe, expect, it } from "vitest";
import { cleanItems } from "../src/ingestion/clean";
import { classify } from "../src/processing/classify";
import { summaryInputHash, summarySources } from "../src/ingestion/cluster";
import { parseTrustProxy } from "../src/api/rate-limit";
import { HttpError, isTransientError, parseRetryAfter } from "../src/sources/adapters";
import { RetryError, withRetry } from "../src/lib/retry";
import type { SourceRow } from "../src/db/schema";

const now = new Date("2026-12-01T12:00:00Z");
const src = (config: Record<string, unknown> = {}) => ({ id: 1, slug: "s", name: "S", config }) as unknown as SourceRow;

describe("feed cleaning", () => {
  it("strips HTML and entities, and trims feed boilerplate", () => {
    const [item] = cleanItems(
      src(),
      [
        {
          title: "Rust &amp; <b>WebAssembly</b> ship together",
          url: "https://example.com/a",
          excerpt: "<p>The two projects <em>now</em> release in lockstep, starting today.</p> The post Rust appeared first on Example.",
          publishedAt: new Date("2026-12-01T10:00:00Z"),
        },
      ],
      90,
      now,
    );
    expect(item!.title).toBe("Rust & WebAssembly ship together");
    expect(item!.excerpt).toBe("The two projects now release in lockstep, starting today.");
  });

  it("canonicalises URLs and drops duplicates within a feed", () => {
    const items = cleanItems(
      src(),
      [
        { title: "Same story twice", url: "http://www.example.com/post/?utm_source=x&b=2&a=1#top", publishedAt: now },
        { title: "Same story twice again", url: "https://example.com/post?a=1&b=2", publishedAt: now },
      ],
      90,
      now,
    );
    expect(items).toHaveLength(1);
    expect(items[0]!.canonicalUrl).toBe("https://example.com/post?a=1&b=2");
  });

  it("validates timestamps: missing → now (estimated), far future → now, too old → dropped", () => {
    const items = cleanItems(
      src(),
      [
        { title: "No date given here", url: "https://e.com/1", publishedAt: null },
        { title: "Dated next year oddly", url: "https://e.com/2", publishedAt: new Date("2027-06-01T00:00:00Z") },
        { title: "Ancient history post", url: "https://e.com/3", publishedAt: new Date("2025-01-01T00:00:00Z") },
      ],
      90,
      now,
    );
    expect(items.map((i) => i.canonicalUrl).sort()).toEqual(["https://e.com/1", "https://e.com/2"]);
    expect(items.find((i) => i.canonicalUrl === "https://e.com/1")!.publishedAtEstimated).toBe(true);
    expect(items.every((i) => i.publishedAt.getTime() === now.getTime())).toBe(true);
  });

  it("applies include/exclude filters, maxItems, short-title and excerpt-length rules", () => {
    const raw = ["Big deal: 50% off headphones", "Kernel 7.0 released", "Kernel 7.1 rc1 released", "Hi"].map((title, i) => ({
      title,
      url: `https://e.com/${i}`,
      excerpt: i === 1 ? "Kernel 7.0 released — with a new scheduler and improved power management." : "short",
      publishedAt: new Date(now.getTime() - i * 60_000),
    }));
    const items = cleanItems(src({ exclude: "off|rc\\d", maxItems: 5 }), raw, 90, now);
    expect(items.map((i) => i.title)).toEqual(["Kernel 7.0 released"]);
    // The title repeated at the start of the excerpt is removed; tiny excerpts become null.
    expect(items[0]!.excerpt).toBe("with a new scheduler and improved power management.");
    expect(cleanItems(src({ maxItems: 1 }), raw, 90, now)).toHaveLength(1);
  });

  it("removes bare URLs from excerpts so they never become summary text", () => {
    const [item] = cleanItems(
      src(),
      [{ title: "Cryptanalysis paper leaked", url: "https://e.com/x", excerpt: "See also https://www.theguardian.com/technology/2026/nov/30/anthropic... https://blog.example/?p=1", publishedAt: now }],
      90,
      now,
    );
    expect(item!.excerpt).toBeNull(); // only "See also" is left, too short to keep
  });

  it("reports items rejected by source filters, including publisher categories", () => {
    const rejected: string[] = [];
    const items = cleanItems(
      src({ excludeCategories: ["Story"], exclude: "webinar" }),
      [
        { title: "Model release notes for developers", url: "https://e.com/a", publishedAt: now, feedCategories: ["Product"] },
        { title: "How Acme uses the model in production", url: "https://e.com/b?utm_source=rss", publishedAt: now, feedCategories: ["story"] },
        { title: "Join our webinar on agents next week", url: "https://e.com/c", publishedAt: now },
      ],
      90,
      now,
      rejected,
    );
    expect(items.map((i) => i.canonicalUrl)).toEqual(["https://e.com/a"]);
    expect(rejected.sort()).toEqual(["https://e.com/b", "https://e.com/c"]);
  });

  it("bounds excerpts at 500 characters (no full articles are stored)", () => {
    const [item] = cleanItems(src(), [{ title: "Long excerpt story", url: "https://e.com/l", excerpt: "word ".repeat(400), publishedAt: now }], 90, now);
    expect(item!.excerpt!.length).toBeLessThanOrEqual(500);
  });
});

describe("summary fingerprint", () => {
  const m = (sourceName: string, sourceWeight: number, title: string, excerpt = "Excerpt text for the story.") => ({
    id: `${sourceName}:${title}`,
    sourceName,
    sourceWeight,
    title,
    excerpt,
    publishedAt: "2026-12-01T10:00:00Z",
  });

  it("is stable for the same inputs and ignores low-ranked extra coverage", () => {
    const base = [m("A", 0.9, "Headline"), m("B", 0.8, "Headline B"), m("C", 0.7, "Headline C")];
    expect(summaryInputHash(base)).toBe(summaryInputHash([...base]));
    expect(summaryInputHash([...base, m("D", 0.2, "Minor blog")])).toBe(summaryInputHash(base));
  });

  it("changes when source text is corrected or a more authoritative source joins", () => {
    const base = [m("A", 0.5, "Headline")];
    expect(summaryInputHash([m("A", 0.5, "Headline (corrected)")])).not.toBe(summaryInputHash(base));
    expect(summaryInputHash([m("A", 0.5, "Headline", "A different excerpt now.")])).not.toBe(summaryInputHash(base));
    expect(summaryInputHash([...base, m("Official", 0.95, "Official post")])).not.toBe(summaryInputHash(base));
  });

  it("selects one article per publisher and resolves equal ranks consistently", () => {
    const articles = [m("A", 0.9, "Second"), m("A", 0.9, "First"), m("B", 0.8, "Another publisher")];
    expect(summarySources(articles).map((source) => source.articleId)).toEqual(["A:First", "B:Another publisher"]);
    expect(summaryInputHash(articles)).toBe(summaryInputHash([...articles].reverse()));
  });
});

describe("retry policy", () => {
  it("parses Retry-After seconds and HTTP dates", () => {
    expect(parseRetryAfter("3")).toBe(3000);
    expect(parseRetryAfter(new Date(Date.now() + 10_000).toUTCString())).toBeGreaterThan(8000);
    expect(parseRetryAfter("soon")).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
  });

  it("classifies transient vs permanent failures", () => {
    expect(isTransientError(new HttpError(503, "x"))).toBe(true);
    expect(isTransientError(new HttpError(429, "x"))).toBe(true);
    expect(isTransientError(new HttpError(408, "x"))).toBe(true);
    expect(isTransientError(new HttpError(404, "x"))).toBe(false);
    expect(isTransientError(new HttpError(403, "x"))).toBe(false);
    expect(isTransientError(Object.assign(new Error("timeout"), { name: "TimeoutError" }))).toBe(true);
    expect(isTransientError(new TypeError("fetch failed"))).toBe(true);
    expect(isTransientError(new Error("Invalid XML"))).toBe(false);
  });

  it("retries transient errors with backoff, honours Retry-After, and is bounded", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    let n = 0;
    const ok = await withRetry(
      async () => {
        n++;
        if (n === 1) throw new HttpError(503, "HTTP 503");
        if (n === 2) throw new HttpError(429, "HTTP 429", 1500);
        return "done";
      },
      { retries: 2, baseMs: 100, maxWaitMs: 5000, sleep },
    );
    expect(ok).toEqual({ value: "done", attempts: 3 });
    expect(waits[0]).toBeGreaterThanOrEqual(80);
    expect(waits[0]).toBeLessThanOrEqual(120);
    expect(waits[1]).toBe(1500);

    await expect(withRetry(async () => Promise.reject(new HttpError(500, "HTTP 500")), { retries: 2, baseMs: 1, sleep })).rejects.toMatchObject({
      attempts: 3,
      message: expect.stringContaining("gave up after 3 attempts"),
    });
  });

  it("does not retry permanent errors or waits longer than allowed", async () => {
    let calls = 0;
    const err = await withRetry(
      async () => {
        calls++;
        throw new HttpError(404, "HTTP 404");
      },
      { retries: 3, sleep: async () => {} },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RetryError);
    expect(calls).toBe(1);

    const slow = (await withRetry(async () => Promise.reject(new HttpError(429, "HTTP 429", 600_000)), { retries: 3, maxWaitMs: 30_000, sleep: async () => {} }).catch(
      (e: unknown) => e,
    )) as RetryError;
    expect(slow.attempts).toBe(1);
    expect(slow.message).toMatch(/not retried/);
  });
});

describe("trust proxy parsing", () => {
  it("maps TRUST_PROXY values to Express settings", () => {
    expect(parseTrustProxy("false")).toBe(false);
    expect(parseTrustProxy("true")).toBe(true);
    expect(parseTrustProxy("2")).toBe(2);
    expect(parseTrustProxy("loopback")).toBe("loopback");
    expect(parseTrustProxy("10.0.0.0/8, loopback")).toBe("10.0.0.0/8, loopback");
  });
});

describe("heuristic classification", () => {
  it("files post-quantum cryptography under security, quantum chips under hardware", () => {
    expect(classify({ title: "Post-quantum cryptography is still safe", text: "New math on lattice problems.", entities: [], sourceCategory: "cloud" }).category).toBe("security");
    expect(classify({ title: "New quantum processor reaches 1,000 qubits", text: "The chip uses superconducting qubits.", entities: [] }).category).toBe("hardware");
  });
});
