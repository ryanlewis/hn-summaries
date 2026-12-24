# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Cloudflare Worker (TypeScript) that turns the Hacker News "best" list into an AI-summarized RSS feed plus an HTML landing page. An hourly cron refreshes the list, summarizes new stories once they clear a points threshold, and saves everything as one JSON document in KV; requests render from that document. Live at `https://hn.rlew.io` (`/feed` for RSS, `/` for the page).

Bun is the toolchain only: it runs the tests, the scripts and the offline preview. Nothing deployed runs on it.

## Commands

```bash
bun run dev        # offline preview on :8000: the real routes over the sample cache
bun run typecheck  # tsc over src/ and scripts/, then `wrangler types` + tsc over src/worker
bun test           # extraction (fixtures/articles), feed GUIDs, the Worker's pieces
bun run worker:dev # wrangler dev: the Worker locally (the AI binding calls the real Workers AI)
bunx wrangler deploy --dry-run --outdir dist   # bundle it as a deploy would, uploading nothing
```

- **Working on the render layer:** `bun run dev` (`scripts/dev.ts`) serves `route()` over `fixtures/cache.sample.json` (~15 records hitting every render branch) plus the files in `public/`. No HN fetch, no summarization, no Cloudflare login. Use it to iterate on `page.ts` / `feed.ts` / `html.ts`.
- The Bun version lives in `.bun-version`, which CI reads. Bun itself ignores the file.
- There is no lint step. Type-checking and `bun test` are the gate.
- Note the `.js` extension on all relative imports (e.g. `import ... from "./config.js"`) — required by `NodeNext` module resolution even though the source is `.ts`. Bun and wrangler resolve these too. Match this when adding files.

## Architecture

Entry: `src/worker/index.ts`. `fetch()` reads the cache from KV and hands it to `route()`; `scheduled()` (the hourly cron) calls `runRefresh()` with the Worker's `RefreshDeps`, then saves the telemetry. The two share state only through KV: the `cache` key holds the stories and the `status` key holds `refreshState` and the browser budget, because each may run in a fresh isolate.

**Refresh pipeline** (`src/refresh.ts`, the orchestrator):
1. `fetchBestIds()` — the ranked ~200 "best" ids from HN's Firebase API.
2. `fetchBestMetadata()` — one sweep fetching current item metadata for every id on the list, at `METADATA_CONCURRENCY` (wider than `CONCURRENCY_LIMIT`; these are cheap single GETs, ~2s for the full list). Its result feeds steps 3 and 4, and is handed to `processStory` so a story clearing the gate isn't fetched twice. (`retryFallback` still does its own fetch — deliberately, since it wants comments/score fresh at the moment it pays for a re-summarize.) Ids HN won't serve are simply absent from the map — **a miss means "no information", never zero**.
3. Each cached story is marked on/off the current best list; on-list survivors get a fresh `rank` + `lastSeenAt` (rank shifts without resummarizing) **and a refreshed `score` + `descendants` from the sweep**. That refresh matters: a story is summarized as it *enters* the list, i.e. at its weakest, so without it every story keeps its entry-day score forever — which is both what `?min_points` filters on and what the feed prints. On a sweep miss the last known figures are kept. `pruneStale()` then drops only stories that have been **off** the list longer than `OFFLIST_RETENTION_MS`, so a story that briefly drops off keeps its summary and isn't re-summarized when it bounces back.
4. New ids (not already cached) are filtered by `MIN_POINTS_TO_SUMMARIZE` — a story is only summarized once it has proven itself, which cuts both feed volume and LLM spend and means the discussion is mature enough to be worth summarizing. Sub-threshold stories are left uncached and re-evaluated every cycle, so they're picked up the moment they cross. Survivors are processed with `p-limit` concurrency (`CONCURRENCY_LIMIT`), capped at `MAX_NEW_PER_REFRESH` per cycle (cost backstop against a wiped-cache re-backfill; overflow defers to the next cycle). Past `deadlineAt` (`WORKER_RUN_BUDGET_MS` into the run) no new story or fallback retry starts, which leaves time to save the cache before the cron's 15-minute limit. The timeouts in `config.ts` are sized to fit that gap: see the sum at `WORKER_RUN_BUDGET_MS`.
5. Per story (`processStory`): reuse the swept item (or fetch it), gather top comments, extract article text via `extractArticleTextTiered` (fetch → browser-render fallback, or use self-post `text`, or fall back to title+discussion), summarize, build a `CachedStory`. The `fallbackReason` is persisted so `/status` can report the fallback rate + reason breakdown.
6. **Fallback-retry pass** (`retryFallback`, gated by `FALLBACK_RETRY_ENABLED`): cached on-list fallbacks are re-extracted in place (least-tried first, bounded by `MAX_FALLBACK_RETRIES` per story, the first of them in the same cycle that added it, so a brief failure can be recovered before the story is published, and not counting tries where the browser tier was needed but skipped, and `MAX_FALLBACK_RETRIES_PER_CYCLE` per cycle) and re-summarized if extraction now succeeds — self-healing for stories the browser tier can later render or that were transiently down. Recovered count surfaces in `/status`. (The normal path never re-summarizes cached ids, so this is the only way an existing fallback flips back to a real summary.)
7. `capCache()` enforces the `MAX_CACHE_STORIES` hard ceiling after all additions — on-list stories are never evicted; while still over cap, off-list stories are dropped oldest-summary-first. Then `saveCache()` writes the whole document to KV in one put.

A story that throws is left uncached and retried next cycle. A failed refresh leaves the cache untouched; an empty best list is treated as a transient error and skipped.

**Module map** (all under `src/`):
- `config.ts` — **every checked-in tunable lives here.** Endpoints, model, timeouts, caps, concurrency, feed defaults. Change behavior here first. Some read `process.env`, which the Worker fills from `vars` in `wrangler.jsonc` and from its secrets.
- `cache.ts` — `CachedStory`/`CacheFile` types plus the bounds, `pruneStale` and `capCache`. Storage is in `worker/store.ts`.
- `hn.ts` — HN Firebase client. `fetchStory`/`fetchComment` return `null` for dead/deleted/non-story/error rather than throwing.
- `extract.ts` — fetch + `@mozilla/readability` extraction with a HEAD pre-check, content-type filtering, and a hard byte cap (streamed). `readableText` is the one Readability implementation; the DOM comes from the caller (`parse`). `extractArticleTextTiered` is what the pipeline calls: it tries the fetch path, then — only on a *recoverable* failure (`error`/`empty`/`timeout`, not `non-html`/`too-large`) — falls back to the browser tier.
- `charset.ts` — `decodeHtml`, which turns a fetched page's bytes into text. The encoding comes from the byte order mark, then the `Content-Type` charset, then a `<meta>` in the first 1024 bytes, else UTF-8.
- `dom-linkedom.ts` — the Worker's DOM: `htmlToArticleText` (Readability) and `htmlToText` (comments and self-posts). `tests/dom-jsdom.ts` is the same pair over jsdom, a reference for the extraction tests; jsdom doesn't run on Workers, so don't import it from `src/`.
- `summarize.ts` — the prompts and `callWithRetry` (exponential backoff). Two prompt shapes: normal (article + HN-reaction sentence) and fallback (title + discussion only, prefixed "Article unavailable —"). The model call is in `worker/summarize.ts`.
- `feed.ts` / `page.ts` — pure renderers (RSS XML via the `feed` lib / landing HTML) from `CachedStory[]`. `page.ts` also emits the static `<head>` metadata: `description`, canonical, RSS autodiscovery (`<link rel="alternate">` for both sorts), Open Graph + Twitter `summary_large_image` cards (image = `/og.png`), and `theme-color`. `html.ts` holds the shared pure-string helpers both use: escaping plus `selectStories` (count/minPoints filtering + rank ordering), `statsLine`, and `summaryHtml`.
- `refresh.ts` — the pipeline above. It takes its platform pieces (cache load/save, extraction, HTML-to-text, summarizer, an optional deadline) as `RefreshDeps`: `worker/index.ts` wires the real ones, `tests/refresh-helpers.ts` stubs them.
- `worker/store.ts` — the KV keys and their loaders. A `CACHE_VERSION` bump invalidates the stored cache (treated as empty if mismatched).
- `worker/browser.ts` — the browser extraction tier: Browser Rendering's `/content` Quick Action, fed back through `htmlToArticleText`. Runs under `BROWSER_CONCURRENCY`, a per-call timeout (`BROWSER_CALL_TIMEOUT_MS`; the first one turns the tier off for the rest of the run) and a daily time budget (`BROWSER_DAILY_BUDGET_MS`; `0` disables the tier).
- `worker/summarize.ts` — the model call, through AI Gateway over the AI binding.
- `worker/timeout.ts` — `withTimeout`, which bounds the model and browser calls.
- `routes.ts` — the request handler: pure, from stories and telemetry to a status, headers and body. Routes: `/`, `/feed` (`?sort=date|points` default `date`, `?count=N` default 30 max 200, `?min_points=N`), `/healthz`, `/status` (refresh telemetry from `refreshState` — including `lastScoreUpdates`, the effective `minPointsToSummarize`, and the two held-back counters `lastGatedByPoints` / `lastGatedNoMetadata` kept separate so an unreachable HN isn't reported as "not popular enough"; note `lastMetadataMisses` covers permanent causes like a dead-but-listed story as well as transient errors — plus a `fallbacks` breakdown: on-list count, fallback count/percent, and a tally by `fallbackReason`), and `/robots.txt` (allow-all). Files in `public/` (favicons + `og.png`, the social-share card) are Workers static assets and never reach it. `/feed` returns 503 until the first refresh populates the cache. Ordering + selection live in `html.ts` (`selectStories`): `points` filters to on-list and sorts by `rank`; `date` keeps recently-off-list stories and sorts by `summaryTime` (generation time, also the RSS item date so new summaries surface in readers).

## Summarization

`worker/summarize.ts` calls `env.AI.run()` through the AI Gateway named by `AI_GATEWAY_ID`. The binding is pre-authenticated, so the Worker holds no key or token.

- `GATEWAY_PROVIDER` picks the model family: `workers-ai` (**default**, billed in neurons), `openai` or `anthropic` (these use a key stored in the gateway).
- `GATEWAY_MODEL` is the model id, default `@cf/deepseek-ai/deepseek-v4.1-flash-1017`.

Each attempt is cancelled after `MODEL_TIMEOUT_MS`, then retried by `callWithRetry`; a story whose attempts all fail stays uncached for the next cycle. Before switching to a metered provider, follow the gateway steps in `docs/workers-migration.md`.

## Deployment

Merging to `main` deploys to production. CI (`.github/workflows/ci.yml`) runs typecheck, tests and a dry-run build, then `wrangler deploy` with the secrets in the `production` environment. `wrangler.jsonc` holds the bindings, the cron, the vars and the `hn.rlew.io` custom domain.

```bash
bunx wrangler tail                # live logs
bunx wrangler deployments list    # what is running
bunx wrangler rollback            # back to the previous version (or revert the PR)
```

A deploy replaces variables set in the dashboard with `vars` from `wrangler.jsonc`, but leaves secrets alone. So `EXTRA_HEAD_HTML` (raw HTML for the landing-page `<head>`, e.g. an analytics tag with a private site id) belongs in a secret: `bunx wrangler secret put EXTRA_HEAD_HTML`.

`docs/workers-migration.md` records why the Worker is built this way, with the measurements behind it.

## Cache & data

The KV key `cache` is the entire persistent story state; summaries are never regenerated for ids already in it. Deleting it forces a full re-summarize on the next refresh (subject to `MAX_NEW_PER_REFRESH` per cycle).

Size is bounded two ways, both in `config.ts`: `pruneStale()` drops off-list entries past `OFFLIST_RETENTION_MS` (time bound), and `capCache()` enforces `MAX_CACHE_STORIES` (hard size bound, on-list never evicted). `/status` surfaces the split (`cache.{total,onList,offList,cap}`) plus `lastPruned`/`lastEvicted` so growth is observable.
