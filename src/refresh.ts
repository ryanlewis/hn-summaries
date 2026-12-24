// Orchestrates one refresh cycle: fetch the best list, summarize new stories
// with bounded concurrency, prune stale entries, and persist atomically.
import pLimit, { type LimitFunction } from "p-limit";
import {
  COMMENTS_TO_FETCH,
  COMMENT_MAX_CHARS,
  CONCURRENCY_LIMIT,
  FALLBACK_RETRY_ENABLED,
  MAX_CACHE_STORIES,
  MAX_FALLBACK_RETRIES,
  MAX_FALLBACK_RETRIES_PER_CYCLE,
  MAX_NEW_PER_REFRESH,
  METADATA_CONCURRENCY,
  MIN_POINTS_TO_SUMMARIZE,
  SELFPOST_TEXT_MAX_CHARS,
} from "./config.js";
import {
  capCache,
  getStories,
  pruneStale,
  type CacheFile,
  type CachedStory,
} from "./cache.js";
import type { ExtractionResult } from "./extract.js";
import { fetchBestIds, fetchComment, fetchStory, type HNStory } from "./hn.js";
import type { SummarizeInput } from "./summarize.js";

/**
 * The pieces of a refresh cycle that touch the platform. The Worker (src/worker/index.ts)
 * wires in KV, linkedom, Browser Rendering and AI Gateway; the tests wire in stubs.
 */
export interface RefreshDeps {
  loadCache(): Promise<CacheFile>;
  saveCache(cache: CacheFile): Promise<void>;
  /** Tiered article extraction (fetch, then the browser tier if there is one). */
  extractArticle(url: string): Promise<ExtractionResult>;
  /** HTML-to-text for HN comment / self-post bodies. */
  htmlToText(html: string): string;
  summarize(input: SummarizeInput): Promise<string>;
  /**
   * Date.now() after which no new story or fallback retry is started. Work not started
   * is left as it was and picked up next cycle, the same as the MAX_NEW_PER_REFRESH
   * overflow. Lets a run with a hard wall-clock limit (a Worker cron) finish and save.
   */
  deadlineAt?: number;
}

export interface RefreshState {
  running: boolean;
  lastRefreshAt: number; // Date.now() of last successful completion
  lastDurationMs: number;
  lastNewCount: number;
  lastRecoveredCount: number; // fallbacks re-summarized successfully by the retry pass
  lastPruned: number; // off-list stories dropped past the retention window
  lastEvicted: number; // off-list stories dropped by the size cap
  lastScoreUpdates: number; // cached on-list stories whose score OR comment count moved
  lastGatedByPoints: number; // new stories with a known score below MIN_POINTS_TO_SUMMARIZE
  lastGatedNoMetadata: number; // new stories held back because the sweep had no score for them
  lastDeferredByDeadline: number; // new stories + fallback retries not started before deps.deadlineAt
  // Best-list ids the sweep couldn't resolve. fetchStory() returns null for permanent
  // reasons (dead/deleted/non-story/untitled) as well as transient errors, so a steady
  // nonzero value here is more likely one dead story still on the list than HN being
  // flaky — don't read it as an error rate.
  lastMetadataMisses: number;
  lastError: string | null;
  totalRefreshes: number;
}

export const refreshState: RefreshState = {
  running: false,
  lastRefreshAt: 0,
  lastDurationMs: 0,
  lastNewCount: 0,
  lastRecoveredCount: 0,
  lastPruned: 0,
  lastEvicted: 0,
  lastScoreUpdates: 0,
  lastGatedByPoints: 0,
  lastGatedNoMetadata: 0,
  lastDeferredByDeadline: 0,
  lastMetadataMisses: 0,
  lastError: null,
  totalRefreshes: 0,
};

async function gatherComments(
  deps: RefreshDeps,
  kids: number[] | undefined,
): Promise<string> {
  const ids = (kids ?? []).slice(0, COMMENTS_TO_FETCH);
  if (ids.length === 0) return "";
  const comments = await Promise.all(ids.map(fetchComment));
  return comments
    .filter((c): c is NonNullable<typeof c> => c !== null && !!c.text)
    .map((c) => {
      const text = deps.htmlToText(c.text!).slice(0, COMMENT_MAX_CHARS);
      // Indent later lines, so a paragraph starting with "- " can't pass for a new comment.
      return text ? `- ${text.replace(/\n(?=[^\n])/g, "\n  ")}` : "";
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * Fetch current metadata for every id on the best list, with bounded concurrency.
 * One sweep serves both jobs a cycle needs it for: refreshing score/comment counts on
 * already-cached stories, and deciding which new stories clear MIN_POINTS_TO_SUMMARIZE.
 * Ids HN won't serve (dead/deleted/transient error) are simply absent from the map —
 * callers treat a miss as "no information", never as zero.
 */
async function fetchBestMetadata(ids: number[]): Promise<Map<number, HNStory>> {
  const limit = pLimit(METADATA_CONCURRENCY);
  const live = new Map<number, HNStory>();
  await Promise.all(
    ids.map((id) =>
      limit(async () => {
        const story = await fetchStory(id);
        if (story) live.set(id, story);
      }),
    ),
  );
  return live;
}

async function processStory(
  deps: RefreshDeps,
  id: number,
  rank: number,
  prefetched?: HNStory,
): Promise<CachedStory | null> {
  // The cycle's metadata sweep already fetched this story; reuse it rather than
  // paying for a second identical GET.
  const story = prefetched ?? (await fetchStory(id));
  if (!story) return null;

  const commentsText = await gatherComments(deps, story.kids);

  // Determine article text (or fallback reason).
  let articleText: string | undefined;
  let fallbackReason: string | undefined;

  if (!story.url) {
    if (story.text) {
      articleText = deps.htmlToText(story.text).slice(0, SELFPOST_TEXT_MAX_CHARS);
    }
    if (!articleText) fallbackReason = "self-post without text";
  } else {
    const extracted = await deps.extractArticle(story.url);
    if (extracted.ok) articleText = extracted.text;
    else fallbackReason = extracted.reason;
  }

  const isFallback = !articleText;

  const summary = await deps.summarize({
    title: story.title!,
    url: story.url,
    articleText,
    fallbackReason,
    commentsText,
  });

  return {
    id,
    title: story.title!,
    url: story.url,
    score: story.score ?? 0,
    by: story.by ?? "unknown",
    time: story.time ?? Math.floor(Date.now() / 1000),
    descendants: story.descendants ?? 0,
    summary,
    isFallback,
    fallbackReason: isFallback ? fallbackReason : undefined,
    generatedAt: Date.now(),
    rank,
    onList: true,
    lastSeenAt: Date.now(),
  };
}

/**
 * Re-extract an existing on-list fallback story in place. Bumps the attempt counter,
 * unless the browser tier was needed but skipped; only pays for a re-summarize when
 * extraction now succeeds. Returns true if the story was recovered (flipped out of
 * fallback). Mutates `story` directly.
 */
async function retryFallback(
  deps: RefreshDeps,
  story: CachedStory,
): Promise<boolean> {
  story.fallbackAttempts = (story.fallbackAttempts ?? 0) + 1;
  if (!story.url) return false; // self-post fallbacks aren't recoverable by extraction

  const extracted = await deps.extractArticle(story.url);
  if (!extracted.ok) {
    story.fallbackReason = extracted.reason; // record the latest reason
    // The browser tier wasn't tried, so this attempt says nothing about the story.
    if (extracted.renderSkipped) story.fallbackAttempts--;
    return false;
  }

  // Extraction succeeded this time — re-summarize against the real article. Refresh the
  // item first to pick up current comments/score. If HN no longer serves it (deleted/dead
  // or a transient error), don't pay for a re-summarize or promote a stale entry out of
  // fallback — leave it as-is; a later cycle retries, or it ages off the list and is pruned.
  const fresh = await fetchStory(story.id);
  if (!fresh) return false;

  const commentsText = await gatherComments(deps, fresh.kids);
  const summary = await deps.summarize({
    title: story.title,
    url: story.url,
    articleText: extracted.text,
    commentsText,
  });
  story.summary = summary;
  story.isFallback = false;
  story.fallbackReason = undefined;
  story.generatedAt = Date.now();
  story.score = fresh.score ?? story.score;
  story.descendants = fresh.descendants ?? story.descendants;
  return true;
}

/**
 * Mark every cached story on/off the current best list. On-list stories get a fresh
 * rank + lastSeenAt; off-list stories keep their summary (so a bounce-back isn't
 * re-summarized) and start/continue their retention clock.
 *
 * On-list stories also get their score + comment count refreshed. Without this they keep
 * whatever they had at summarization time — which is the moment they were *weakest*,
 * since a story is summarized as it enters the list. That stale number is what min_points
 * filters on and what the feed prints, so a #1 story with 1600 points was being served as
 * "209 points" forever. Returns how many stories had either figure move.
 */
function markStories(
  cache: CacheFile,
  rankOf: Map<number, number>,
  live: Map<number, HNStory>,
  now: number,
): number {
  let scoreUpdates = 0;
  for (const story of Object.values(cache.stories)) {
    const on = rankOf.has(story.id);
    story.onList = on;
    if (on) {
      story.rank = rankOf.get(story.id)!;
      story.lastSeenAt = now;
      const fresh = live.get(story.id);
      // A miss means HN didn't serve the item this cycle — keep the last known
      // figures rather than zeroing a story out on a transient error.
      if (fresh) {
        const score = fresh.score ?? story.score;
        const descendants = fresh.descendants ?? story.descendants;
        if (score !== story.score || descendants !== story.descendants) {
          scoreUpdates++;
        }
        story.score = score;
        story.descendants = descendants;
      }
    } else if (!story.lastSeenAt) {
      story.lastSeenAt = now;
    }
  }
  return scoreUpdates;
}

/**
 * Pick the new stories to summarize this cycle, best ranked first. Only stories that have
 * proven themselves qualify: one below the threshold is left uncached and re-evaluated
 * every cycle, so it's picked up the moment it crosses — by which point its discussion is
 * worth summarizing too.
 *
 * The two reasons a story is held back are counted separately: genuinely below the
 * threshold, versus absent from the sweep so we have no score to judge it on. Rolling
 * them together would report HN being unreachable as "not popular enough", which is
 * exactly the wrong conclusion to draw from a quiet feed. (At threshold 0 the `?? 0`
 * admits sweep misses, so both counters stay 0 and behaviour matches the pre-gate
 * pipeline: processStory refetches and leaves them uncached on failure.)
 */
function selectNew(cache: CacheFile, bestIds: number[], live: Map<number, HNStory>) {
  const uncached = bestIds.filter((id) => !cache.stories[String(id)]);
  let gatedByPoints = 0;
  let gatedByMissingMetadata = 0;
  const allNew = uncached.filter((id) => {
    const fresh = live.get(id);
    if ((fresh?.score ?? 0) >= MIN_POINTS_TO_SUMMARIZE) return true;
    if (fresh) gatedByPoints++;
    else gatedByMissingMetadata++;
    return false;
  });
  const toProcess = allNew.slice(0, MAX_NEW_PER_REFRESH);
  const deferredByCap = allNew.length - toProcess.length;
  return { toProcess, deferredByCap, gatedByPoints, gatedByMissingMetadata };
}

const pastDeadline = (deps: RefreshDeps) =>
  deps.deadlineAt !== undefined && Date.now() > deps.deadlineAt;

/** Summarize `toProcess` into the cache. A story that fails is left out of it. */
async function summarizeNew(
  deps: RefreshDeps,
  cache: CacheFile,
  toProcess: number[],
  rankOf: Map<number, number>,
  live: Map<number, HNStory>,
  limit: LimitFunction,
) {
  let done = 0;
  let deferredByDeadline = 0;
  await Promise.all(
    toProcess.map((id) =>
      limit(async () => {
        if (pastDeadline(deps)) {
          deferredByDeadline++;
          return; // left uncached; picked up next cycle
        }
        try {
          const entry = await processStory(deps, id, rankOf.get(id)!, live.get(id));
          if (entry) {
            cache.stories[String(id)] = entry;
            done++;
            console.log(
              `[refresh] (${done}/${toProcess.length}) #${id} ${
                entry.isFallback ? "[fallback] " : ""
              }${entry.title.slice(0, 70)}`,
            );
          }
        } catch (err) {
          // leave uncached; retried next cycle
          console.error(
            `[refresh] story ${id} failed:`,
            err instanceof Error ? err.message : err,
          );
        }
      }),
    ),
  );
  return { done, deferredByDeadline };
}

/** The cached fallbacks to retry this cycle, in the order to start them. */
function selectFallbacks(cache: CacheFile): CachedStory[] {
  if (!FALLBACK_RETRY_ENABLED) return [];
  return Object.values(cache.stories)
    .filter(
      (s) =>
        s.onList !== false &&
        s.isFallback &&
        s.url &&
        (s.fallbackAttempts ?? 0) < MAX_FALLBACK_RETRIES,
    )
    // Least-tried first (fair first attempt for all), then by rank so the most
    // visible top-of-feed fallbacks are recovered soonest.
    .sort(
      (a, b) =>
        (a.fallbackAttempts ?? 0) - (b.fallbackAttempts ?? 0) ||
        a.rank - b.rank,
    )
    .slice(0, MAX_FALLBACK_RETRIES_PER_CYCLE);
}

/**
 * Retry pass: re-extract a bounded set of existing on-list fallbacks so the browser tier
 * (and recovered sites) can backfill stories already in the cache, which the normal path
 * never re-summarizes.
 */
async function retryFallbacks(
  deps: RefreshDeps,
  retryable: CachedStory[],
  limit: LimitFunction,
) {
  let recovered = 0;
  let deferredByDeadline = 0;
  await Promise.all(
    retryable.map((story) =>
      limit(async () => {
        if (pastDeadline(deps)) {
          deferredByDeadline++;
          return;
        }
        try {
          if (await retryFallback(deps, story)) {
            recovered++;
            console.log(
              `[refresh] recovered fallback #${story.id} ${story.title.slice(0, 70)}`,
            );
          }
        } catch (err) {
          console.error(
            `[refresh] fallback retry ${story.id} failed:`,
            err instanceof Error ? err.message : err,
          );
        }
      }),
    ),
  );
  if (retryable.length > 0) {
    console.log(`[refresh] fallback retry: ${recovered}/${retryable.length} recovered`);
  }
  return { recovered, deferredByDeadline };
}

/** Run a single refresh cycle. Safe to call repeatedly; no-ops if already running. */
export async function runRefresh(deps: RefreshDeps): Promise<void> {
  if (refreshState.running) {
    console.log("[refresh] already running, skipping");
    return;
  }
  refreshState.running = true;
  const started = Date.now();
  try {
    // Work on a private clone, so a cycle that fails part-way never leaves half its
    // changes in whatever loadCache() returned. saveCache() stores the result at the end.
    const cache = structuredClone(await deps.loadCache());
    const bestIds = await fetchBestIds();
    if (bestIds.length === 0) {
      console.warn("[refresh] best list empty — leaving cache untouched");
      // Surface this in /status: lastRefreshAt stays at the last *successful* cycle, so
      // without this an operator can't tell "refreshing fine" from "repeatedly empty".
      refreshState.lastError = "best list empty — cycle skipped (transient)";
      return;
    }
    const now = Date.now();
    const rankOf = new Map(bestIds.map((id, i) => [id, i]));

    // One metadata sweep for the whole list, reused below for both the score refresh
    // and the points gate.
    const live = await fetchBestMetadata(bestIds);
    const metadataMisses = bestIds.length - live.size;

    const scoreUpdates = markStories(cache, rankOf, live, now);
    const { toProcess, deferredByCap, gatedByPoints, gatedByMissingMetadata } =
      selectNew(cache, bestIds, live);
    const removed = pruneStale(cache, now); // only stories off-list past the retention window
    console.log(
      `[refresh] ${bestIds.length} best; ${scoreUpdates} scores updated; ${toProcess.length} new to summarize${
        deferredByCap > 0 ? ` (+${deferredByCap} deferred to next cycle by cap)` : ""
      }${
        gatedByPoints > 0
          ? `; ${gatedByPoints} below ${MIN_POINTS_TO_SUMMARIZE}pts`
          : ""
      }${
        gatedByMissingMetadata > 0
          ? `; ${gatedByMissingMetadata} held (no metadata)`
          : ""
      }${
        metadataMisses > 0 ? `; ${metadataMisses} metadata misses` : ""
      }; ${removed} pruned; cache ${Object.keys(cache.stories).length}`,
    );

    // Chosen before new stories are added: one that falls back in this cycle was only just
    // tried, so its first retry waits for the next.
    const retryable = selectFallbacks(cache);

    const limit = pLimit(CONCURRENCY_LIMIT); // shared by the new stories and the retries
    const added = await summarizeNew(deps, cache, toProcess, rankOf, live, limit);
    const retried = await retryFallbacks(deps, retryable, limit);
    const deferredByDeadline = added.deferredByDeadline + retried.deferredByDeadline;

    // Size backstop: enforce the hard ceiling after all additions, evicting the
    // oldest off-list summaries first (on-list stories are never evicted).
    const evicted = capCache(cache, MAX_CACHE_STORIES);
    if (evicted > 0) {
      console.log(
        `[refresh] size cap: evicted ${evicted}; cache ${Object.keys(cache.stories).length}/${MAX_CACHE_STORIES}`,
      );
    }

    if (deferredByDeadline > 0) {
      console.log(`[refresh] deadline: ${deferredByDeadline} not started, left for next cycle`);
    }

    cache.updatedAt = Date.now();
    await deps.saveCache(cache);

    refreshState.lastNewCount = added.done;
    refreshState.lastRecoveredCount = retried.recovered;
    refreshState.lastPruned = removed;
    refreshState.lastEvicted = evicted;
    refreshState.lastScoreUpdates = scoreUpdates;
    refreshState.lastGatedByPoints = gatedByPoints;
    refreshState.lastGatedNoMetadata = gatedByMissingMetadata;
    refreshState.lastDeferredByDeadline = deferredByDeadline;
    refreshState.lastMetadataMisses = metadataMisses;
    refreshState.lastRefreshAt = Date.now();
    refreshState.lastError = null;
    refreshState.totalRefreshes++;
    console.log(
      `[refresh] done in ${((Date.now() - started) / 1000).toFixed(
        1,
      )}s; cache has ${getStories(cache).length} stories`,
    );
  } catch (err) {
    refreshState.lastError = err instanceof Error ? err.message : String(err);
    console.error("[refresh] cycle failed:", refreshState.lastError);
  } finally {
    refreshState.lastDurationMs = Date.now() - started;
    refreshState.running = false;
  }
}
