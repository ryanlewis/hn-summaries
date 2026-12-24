// Central configuration. Every tunable lives here.

// --- Data sources ---
export const HN_BEST_URL = "https://hacker-news.firebaseio.com/v0/beststories.json";
export const HN_ITEM_URL = (id: number) =>
  `https://hacker-news.firebaseio.com/v0/item/${id}.json`;
export const HN_COMMENTS_URL = (id: number) =>
  `https://news.ycombinator.com/item?id=${id}`;

/**
 * Parse an integer env var, falling back to `fallback` when unset or garbage.
 *
 * Most numeric config here is a plain `Number(process.env.X ?? default)`, which turns a
 * typo into NaN and lets it propagate. That's tolerable where NaN fails loudly, but the
 * ones read through this fail badly: a NaN concurrency makes pLimit() throw on every cycle,
 * a NaN points threshold compares false against every score, silently summarizing nothing
 * and looking exactly like "HN was quiet today", and a NaN browser timeout fires at once
 * and makes the daily browser budget NaN, which never runs out. All are one typo away in a
 * Worker variable.
 */
function intEnv(raw: string | undefined, fallback: number, min: number): number {
  // Empty/whitespace-only counts as unset: `Number("")` is 0, so an empty
  // MIN_POINTS_TO_SUMMARIZE variable would otherwise read as a deliberate 0 and
  // silently switch the gate off.
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

// --- Refresh / pipeline ---
export const REFRESH_INTERVAL_MS = 60 * 60 * 1000; // hourly, matching the cron in wrangler.jsonc; feeds /status
export const CONCURRENCY_LIMIT = 5; // parallel fetch+summarize workers
// Hard cap on how many NEW stories are summarized per refresh cycle. Steady-state
// churn is well under this, so it never bites normally — it's a cost backstop so a
// wiped cache can't silently re-summarize the whole list in one hour. Excess
// stories are picked up on subsequent refreshes.
export const MAX_NEW_PER_REFRESH = 60;
// Concurrency for the per-cycle metadata sweep over the best list. These are cheap
// single-GET item reads (no extraction, no summarization), so they run wider than
// CONCURRENCY_LIMIT — the whole ~200-story sweep should finish in a few seconds.
export const METADATA_CONCURRENCY = intEnv(process.env.METADATA_CONCURRENCY, 12, 1);
// A story must reach this many points before it is summarized at all.
//
// Without a gate every story that so much as touches the best list gets summarized
// (~100/day), and each one is summarized at its *weakest* moment — on entry, when the
// discussion is a handful of comments. Waiting for a story to prove itself cuts both
// the feed volume and the LLM spend, and means the discussion summary is written
// against a mature thread.
//
// Measured against a live best list (~200 stories, median 59 points), roughly:
//   0   -> ~100/day (every story that touches the list)
//   100 -> ~30/day
//   300 -> ~13/day   <- default
//   500 -> ~6/day
// Set to 0 to restore the old summarize-everything behaviour.
export const MIN_POINTS_TO_SUMMARIZE = intEnv(
  process.env.MIN_POINTS_TO_SUMMARIZE,
  300,
  0,
);

// --- Article extraction ---
export const ARTICLE_FETCH_TIMEOUT_MS = 15_000;
export const ARTICLE_MAX_BYTES = 500_000; // cap body download before extraction
export const ARTICLE_TEXT_MAX_CHARS = 12_000; // ~3k tokens fed to the model
export const SELFPOST_TEXT_MAX_CHARS = 4_000;
export const USER_AGENT =
  "Mozilla/5.0 (compatible; HN-Summaries/1.0; +https://hn-summaries.exe.xyz)";

// --- Browser extraction (tiered fallback) ---
// When the plain fetch+Readability path fails with a *recoverable* reason, a real
// browser (Cloudflare Browser Rendering) renders the page and we re-run Readability over
// the rendered DOM. This is far heavier than fetch, so it's budgeted
// (BROWSER_DAILY_BUDGET_MS), throttled separately, and only invoked on the recoverable
// reasons below — never the default path.
export const BROWSER_CONCURRENCY = intEnv(process.env.BROWSER_CONCURRENCY, 2, 1);
export const BROWSER_TIMEOUT_MS = intEnv(process.env.BROWSER_TIMEOUT_MS, 20_000, 1);
// Fetch-path failures a browser render can plausibly recover. non-html / too-large are
// excluded — a renderer won't turn a PDF or an oversized file into an article.
export const BROWSER_RECOVERABLE_REASONS = ["error", "empty", "timeout"] as const;

// --- Fallback retry ---
// Already-cached fallbacks are never re-summarized by the normal path (ids in the cache
// are skipped). This pass re-runs extraction on existing on-list fallbacks each cycle and
// re-summarizes any that now succeed — recovering stories the browser tier can render or
// that were transiently down. Each story is retried at most MAX_FALLBACK_RETRIES times so
// hard paywalls/blocks aren't re-attempted forever; the per-cycle cap bounds the cost.
export const FALLBACK_RETRY_ENABLED =
  (process.env.FALLBACK_RETRY_ENABLED ?? "true") !== "false";
export const MAX_FALLBACK_RETRIES = Number(process.env.MAX_FALLBACK_RETRIES ?? 3);
export const MAX_FALLBACK_RETRIES_PER_CYCLE = Number(
  process.env.MAX_FALLBACK_RETRIES_PER_CYCLE ?? 10,
);

// --- Comments (for the "HN reaction" sentence) ---
export const COMMENTS_TO_FETCH = 10;
export const COMMENT_MAX_CHARS = 400;

// --- Retry/backoff for the gateway ---
export const RETRY_ATTEMPTS = 3;
export const RETRY_BASE_DELAY_MS = 2_000; // 2s, 4s exponential

// --- Feed ---
export const DEFAULT_FEED_COUNT = 30;
export const MAX_FEED_COUNT = 200;
// Public origin (no trailing slash, no path). Feed lives at <origin>/feed.
export const PUBLIC_ORIGIN = (
  process.env.PUBLIC_URL ?? "https://hn.rlew.io"
)
  .replace(/\/+$/, "")
  .replace(/\/feed$/, "");
export const FEED_PATH = "/feed";
export const FEED_URL = `${PUBLIC_ORIGIN}${FEED_PATH}`;
export const REPO_URL = "https://github.com/ryanlewis/hn-summaries";

// Feed ordering, switchable via ?sort=.
//   "date"   — rolling stream, newest summary first. Keeps stories that recently fell off
//              the best list (until they're pruned at OFFLIST_RETENTION_MS), so the view
//              keeps moving as new summaries land.
//   "points" — the HN best-list ranking, on-list stories only. An entry vanishes the moment
//              the story leaves the best list.
// "date" is the default so a reader's view doesn't appear frozen on slow-moving top stories.
export const FEED_SORTS = ["date", "points"] as const;
export type FeedSort = (typeof FEED_SORTS)[number];
export const DEFAULT_FEED_SORT: FeedSort = "date";
// In the points view, a story is flagged "about to roll off" once its rank is within this
// many places of the bottom of the best list (~200 long), so subscribers see it coming.
export const ROLLOFF_WARN_BAND = 25;

// --- Cache ---
export const CACHE_VERSION = 1 as const;
// Keep summaries for stories that temporarily fall off the best list, so a story
// that bounces off and back isn't re-summarized. Off-list entries are pruned only
// once they've been gone this long (the best list's bottom churns hourly). Bounce-backs
// resolve within hours, so a few days is ample; the feed only ever serves the freshest
// MAX_FEED_COUNT anyway, so a longer tail is just unservable weight.
export const OFFLIST_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
// Hard ceiling on total cached stories — a *size* backstop beneath the time-based prune,
// so the cache can't balloon if churn spikes or the best list grows. On-list stories are
// always kept (the live working set + the points feed); when still over cap, off-list
// stories are evicted oldest-summary-first. Sized as on-list (~200) + a rolling off-list
// tail, kept just above MAX_FEED_COUNT so a full-depth date feed stays servable.
export const MAX_CACHE_STORIES = 250;

// --- Cloudflare Worker (src/worker/) ---
// The Worker reaches every model through an AI Gateway via the AI binding. Requests over
// the binding are pre-authenticated inside the account, and a provider key, when there
// is one, is stored in the gateway (BYOK), so the Worker holds no key or token.
//
// "default" is the account's auto-created gateway, used for the Workers AI soak. Before
// pointing GATEWAY_PROVIDER at a metered provider, create a dedicated gateway with
// "Require provider credentials" on and set AI_GATEWAY_ID to it; see
// docs/workers-migration.md.
export const AI_GATEWAY_ID = process.env.AI_GATEWAY_ID ?? "default";
// Which model family sits behind the gateway:
//   "workers-ai" — Cloudflare-hosted (@cf/...); billed in Workers AI neurons, no key.
//   "openai" / "anthropic" — a third-party model through the gateway's stored key.
export const GATEWAY_PROVIDERS = ["workers-ai", "openai", "anthropic"] as const;
export type GatewayProvider = (typeof GATEWAY_PROVIDERS)[number];
export const GATEWAY_PROVIDER: GatewayProvider = (
  GATEWAY_PROVIDERS as readonly string[]
).includes(process.env.GATEWAY_PROVIDER ?? "")
  ? (process.env.GATEWAY_PROVIDER as GatewayProvider)
  : "workers-ai";
// Model id as the provider names it (no "openai/" style prefix; that's added per provider).
export const GATEWAY_MODEL =
  process.env.GATEWAY_MODEL ?? "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
// Output cap for Workers AI. Some of its models default to a few hundred tokens, and
// reasoning models spend part of the cap thinking, so this is headroom, not length.
export const WORKERS_AI_MAX_TOKENS = 2048;
// A cron invocation is killed after 15 minutes of wall clock, losing the whole cycle.
// Stop starting new stories this long into a run, leaving 7 minutes for in-flight ones
// to finish and the cache to be saved. On the default settings the slowest story, with
// every call taking its full limit, takes 6 min 24 s: HN item 10 s, comments 8 s, article
// HEAD and GET 15 s each, three turns of the browser tier at 50 s (CONCURRENCY_LIMIT
// stories, BROWSER_CONCURRENCY at a time), three model attempts at 60 s, and 6 s of
// backoff. Raising any timeout, CONCURRENCY_LIMIT or the retry settings lengthens it, and
// so does lowering BROWSER_CONCURRENCY. tests/worker.test.ts checks the defaults only:
// BROWSER_TIMEOUT_MS and BROWSER_CONCURRENCY can also be set as Worker variables, so
// re-do the sum before setting those.
export const WORKER_RUN_BUDGET_MS = 8 * 60 * 1000;
// Per model attempt. The default model takes 2-6 s; the slowest one compared took 29 s.
export const MODEL_TIMEOUT_MS = 60_000;
// Per Browser Rendering call. Cloudflare is asked to give up first: actionTimeout, when
// set, limits the whole request, page load included
// (https://developers.cloudflare.com/browser-run/reference/timeouts/; maximum 2 min).
// The call timeout, 5 s later, is a backstop for a call that never answers.
export const BROWSER_ACTION_TIMEOUT_MS = BROWSER_TIMEOUT_MS + 25_000;
export const BROWSER_CALL_TIMEOUT_MS = BROWSER_ACTION_TIMEOUT_MS + 5_000;
// Browser Rendering (the Worker's browser tier) daily budget, measured from each
// response's X-Browser-Ms-Used. Workers Paid includes 10 browser hours a month; 15
// minutes a day keeps a 31-day month under 8. Past the budget, the tier is skipped
// until the next UTC day. 0 disables the tier.
export const BROWSER_DAILY_BUDGET_MS = intEnv(
  process.env.BROWSER_DAILY_BUDGET_MS,
  15 * 60 * 1000,
  0,
);
