"use client";

import Link from "next/link";
import { motion } from "framer-motion";
import { ArrowLeft, ArrowUpRight, Clock, Hash, Lightbulb, MessageSquare, Radar, Sparkles, Star } from "lucide-react";
import type { StoryResponse } from "@interval/shared";
import { useStory } from "@/lib/queries";
import { ApiError } from "@/lib/api";
import { categoryStyle } from "@/lib/categories";
import { compactNumber, fullDateTime, hostname } from "@/lib/format";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState, ErrorState } from "@/components/dashboard/states";
import { CategoryChip, DemoBadge, TimeStamp } from "./bits";
import { SaveButton } from "@/components/account/save-button";

export function StoryView({ id, initialData }: { id: string; initialData?: StoryResponse }) {
  const { data, isLoading, isError, error, refetch } = useStory(id, initialData);
  const story = data?.story;

  if (isLoading)
    return (
      <div className="mx-auto max-w-4xl space-y-5 px-4 py-16 sm:px-6" aria-busy="true">
        <Skeleton className="h-3 w-40" />
        <Skeleton className="h-12 w-11/12" />
        <Skeleton className="h-12 w-8/12" />
        <Skeleton className="mt-6 h-5 w-full" />
        <Skeleton className="h-5 w-10/12" />
      </div>
    );

  if (isError)
    return (
      <div className="mx-auto max-w-4xl px-4 py-16 sm:px-6">
        {error instanceof ApiError && (error.status === 404 || error.status === 400) ? (
          <EmptyState
            title="Story not found"
            description="It may have been removed or merged into another story."
            action={<Link href="/" className="text-sm text-accent hover:underline">Back to the briefing</Link>}
          />
        ) : (
          <ErrorState error={error} onRetry={() => refetch()} />
        )}
      </div>
    );

  if (!story) return null;

  const summaryArticles = story.summaryArticles?.length ? story.summaryArticles : null;
  const sourceArticles = summaryArticles ?? story.articles;
  const analysis = story.coverageAnalysis;
  const summariesByArticle = new Map(analysis?.sourceSummaries.map((source) => [source.articleId, source.summary]));
  const timestamps = [
    { label: "First published", iso: story.publishedAt },
    story.updatedAt !== story.publishedAt ? { label: "Latest coverage", iso: story.updatedAt } : null,
    story.eventAt ? { label: "Event date", iso: story.eventAt } : null,
    { label: "Collected by Interval", iso: story.ingestedAt },
  ].filter(Boolean) as { label: string; iso: string }[];

  return (
    <article style={categoryStyle(story.category)} className="mx-auto max-w-[1200px] px-4 pb-10 pt-10 sm:px-6 lg:px-10 lg:pt-14">
      <Link href="/" className="inline-flex items-center gap-1.5 text-[13px] text-muted hover:text-fg">
        <ArrowLeft className="size-4" aria-hidden /> Back to briefing
      </Link>

      <div className="mt-10 grid gap-12 lg:grid-cols-[1fr_320px]">
        <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4 }}>
          <div className="flex flex-wrap items-center gap-3">
            <CategoryChip id={story.category} />
            {story.categories
              .filter((c) => c !== story.category)
              .map((c) => (
                <CategoryChip key={c} id={c} size="xs" className="opacity-70" />
              ))}
            {story.isDemo && <DemoBadge />}
          </div>
          <h1 className="mt-5 font-serif text-[38px] leading-[1.05] tracking-[-0.01em] sm:text-[52px]">{story.title}</h1>

          {story.summary && (
            <section aria-labelledby="story-summary" className="mt-6 max-w-[65ch]">
              <h2 id="story-summary" className="eyebrow flex items-center gap-1.5 text-faint">
                {story.summarySource === "llm" && <Sparkles className="size-3.5" aria-hidden />}
                {analysis ? "AI summaries by publisher" : story.summarySource === "llm" ? "AI summary" : "Summary"}
              </h2>
              {analysis ? (
                <div className="mt-4 space-y-5">
                  {sourceArticles.map((article) => (
                    <div key={article.id}>
                      <h3 className="text-sm font-semibold text-fg">{article.sourceName}</h3>
                      <p className="mt-1 text-sm leading-relaxed text-muted">{summariesByArticle.get(article.id)}</p>
                    </div>
                  ))}
                  {analysis.comparison && (
                    <div className="border-t border-line pt-4">
                      <h3 className="text-sm font-semibold text-fg">How the coverage compares</h3>
                      <p className="mt-1 text-sm leading-relaxed text-muted">{analysis.comparison}</p>
                    </div>
                  )}
                </div>
              ) : (
                <p className="mt-2 text-sm leading-relaxed text-muted">{story.summary}</p>
              )}
              {story.isDemo ? (
                <p className="mt-3 text-sm text-faint">Fictional demonstration story.</p>
              ) : sourceArticles.length > 0 ? (
                <div className="mt-4">
                  <h3 className="text-sm font-semibold text-fg">
                    {summaryArticles ? "Sources used in this summary" : "Source coverage"}
                  </h3>
                  <ul className="mt-1.5 space-y-1 text-sm text-muted">
                    {sourceArticles.map((article) => (
                      <li key={article.id}>
                        <a
                          href={article.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="underline decoration-line-strong underline-offset-4 hover:text-fg"
                        >
                          {article.sourceName} · {article.title} <ArrowUpRight className="inline size-3.5" aria-hidden />
                        </a>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </section>
          )}

          {story.whyItMatters ? (
            <div className="mt-8 border-l-2 border-[color:var(--c)] bg-[color:var(--c)]/[0.06] p-5">
              <div className="mb-2 flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.1em] text-[color:var(--c)]">
                <Lightbulb className="size-4" aria-hidden /> Why it matters
              </div>
              <p className="text-[16px] leading-relaxed text-fg">{story.whyItMatters}</p>
            </div>
          ) : (
            <div className="mt-8 flex gap-3 border border-line p-5 text-[14px] text-muted">
              <Radar className="mt-0.5 size-4 shrink-0" aria-hidden />
              <span>{story.signal}</span>
            </div>
          )}

          <div className="mt-8 flex flex-wrap items-center gap-3">
            <a
              href={story.primaryUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 bg-fg px-5 py-3 text-[14px] font-medium text-bg transition-opacity hover:opacity-90"
            >
              Read on {story.primarySource} <ArrowUpRight className="size-4" aria-hidden />
            </a>
            <SaveButton story={story} withLabel className="px-4 py-3 text-[14px]" />
          </div>

          <section aria-labelledby="coverage" className="mt-16">
            <h2 id="coverage" className="eyebrow mb-4">
              Coverage · {story.articles.length} {story.articles.length === 1 ? "article" : "articles"} from {story.sourceCount}{" "}
              {story.sourceCount === 1 ? "source" : "sources"}
            </h2>
            <ul className="ruled">
              {story.articles.map((a) => (
                <li key={a.id} className="group p-5">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-faint">
                    <span className="font-medium text-muted">{a.sourceName}</span>
                    <span aria-hidden>·</span>
                    <TimeStamp iso={a.publishedAt} />
                    {a.author && (
                      <>
                        <span aria-hidden>·</span>
                        <span>{a.author}</span>
                      </>
                    )}
                    {a.engagement?.points ? (
                      <span className="inline-flex items-center gap-1">
                        <MessageSquare className="size-3" aria-hidden /> {compactNumber(a.engagement.points)} pts ·{" "}
                        {compactNumber(a.engagement.comments ?? 0)} comments
                      </span>
                    ) : null}
                    {a.engagement?.stars ? (
                      <span className="inline-flex items-center gap-1">
                        <Star className="size-3" aria-hidden /> {compactNumber(a.engagement.stars)}
                      </span>
                    ) : null}
                  </div>
                  <a
                    href={a.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-1.5 flex items-start justify-between gap-4 text-[16px] font-medium leading-snug text-fg"
                  >
                    <span className="link-underline">{a.title}</span>
                    <ArrowUpRight className="mt-1 size-4 shrink-0 text-faint group-hover:text-fg" aria-hidden />
                  </a>
                  {a.excerpt && <p className="mt-2 line-clamp-3 text-[14px] leading-relaxed text-muted">{a.excerpt}</p>}
                  <div className="mt-2 flex gap-4 font-mono text-[11px] text-faint">
                    <span>{hostname(a.url)}</span>
                    {a.discussionUrl && (
                      <a href={a.discussionUrl} target="_blank" rel="noopener noreferrer" className="hover:text-fg">
                        Discussion ↗
                      </a>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </motion.div>

        <aside className="space-y-10 lg:sticky lg:top-24 lg:self-start">
          <section aria-labelledby="ts">
            <h2 id="ts" className="eyebrow mb-3 flex items-center gap-2">
              <Clock className="size-3.5" aria-hidden /> Timestamps
            </h2>
            <dl className="space-y-3 text-[13px]">
              {timestamps.map((t) => (
                <div key={t.label} className="flex flex-col">
                  <dt className="text-faint">{t.label}</dt>
                  <dd className="text-fg tabular">{fullDateTime(t.iso)}</dd>
                </div>
              ))}
            </dl>
          </section>

          <section aria-labelledby="signals">
            <h2 id="signals" className="eyebrow mb-3">Signals</h2>
            <dl className="grid grid-cols-2 gap-px border border-line bg-line text-[13px]">
              {[
                ["Importance", `${story.importance}/100`],
                ["Sources", String(story.sourceCount)],
                ["Points", story.engagement?.points ? compactNumber(story.engagement.points) : "—"],
                ["Comments", story.engagement?.comments ? compactNumber(story.engagement.comments) : "—"],
              ].map(([k, v]) => (
                <div key={k} className="bg-bg p-3">
                  <dt className="text-faint">{k}</dt>
                  <dd className="mt-1 text-[18px] font-semibold text-fg tabular">{v}</dd>
                </div>
              ))}
            </dl>
          </section>

          {story.entities.length > 0 && (
            <section aria-labelledby="entities">
              <h2 id="entities" className="eyebrow mb-3">Companies &amp; technologies</h2>
              <ul className="flex flex-wrap gap-1.5">
                {story.entities.map((e) => (
                  <li key={e.name}>
                    <Link
                      href={`/?range=30d&topic=${encodeURIComponent(e.name)}#feed`}
                      className="inline-flex items-center gap-1 rounded-[2px] border border-line px-2 py-1 text-[12px] text-muted transition-colors hover:border-line-strong hover:text-fg"
                    >
                      <Hash className="size-3 text-faint" aria-hidden />
                      {e.name}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {story.related.length > 0 && (
            <section aria-labelledby="related">
              <h2 id="related" className="eyebrow mb-3">Related developments</h2>
              <ul className="divide-y divide-line border-y border-line">
                {story.related.map((r) => (
                  <li key={r.id} style={categoryStyle(r.category)}>
                    <Link href={`/story/${r.id}`} className="group block py-3">
                      <CategoryChip id={r.category} size="xs" short />
                      <span className="mt-1 block text-[14px] font-medium leading-snug text-fg group-hover:text-[color:var(--c)]">{r.title}</span>
                      <span className="mt-1 block text-[12px] text-faint">
                        {r.primarySource} · <TimeStamp iso={r.publishedAt} />
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </aside>
      </div>
    </article>
  );
}
