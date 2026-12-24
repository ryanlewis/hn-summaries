# hn-summaries

An AI-summarized RSS feed of [Hacker News's "best"](https://news.ycombinator.com/best) stories. Every entry is a short summary of the **article *and* the HN discussion**, with links to both — a drop-in upgrade over [`hnrss.org/best`](https://hnrss.org/best) that tells you what a story is about before you click.

**🔗 Live:** **<https://hn.rlew.io/feed>** (paste into your RSS reader) · landing page at **<https://hn.rlew.io/>**

---

## Query parameters

| Param | Default | Notes |
|---|---|---|
| `?sort=date\|points` | `date` | `date` = newest summary first, a rolling stream that keeps stories for a few days after they leave the best list. `points` = the live HN best-list rank (on-list only); a story drops out the moment it leaves the list, and each item is labelled with its rank and flagged when near the bottom. |
| `?count=N` | `30` | How many stories to include (max `200`). |
| `?min_points=N` | `0` | Only include stories with at least N points. Scores are refreshed every cycle **while a story is on the best list**, so this filters on current standing rather than standing at summarization time. Stories the `date` sort keeps after they leave the list hold their last on-list score. |

Examples: [`/feed?sort=points`](https://hn.rlew.io/feed?sort=points), [`/feed?count=10`](https://hn.rlew.io/feed?count=10), [`/feed?min_points=300`](https://hn.rlew.io/feed?min_points=300), `/feed?sort=points&count=15&min_points=200`.

## How it works

```mermaid
flowchart TD
    HN["HN Firebase API"] --> Sweep["fetch best IDs<br/>+ current metadata for all ~200"]
    Sweep --> Scores["refresh score + comment count<br/>on cached stories"]
    Sweep --> Gate{"new story<br/>≥ MIN_POINTS_TO_SUMMARIZE?"}
    Gate -->|"no"| Skip["skip — reconsidered next cycle"]
    Gate -->|"yes"| Extract["fetch &amp; extract article text<br/>(Readability/linkedom)"]
    Extract -->|"non-HTML / paywall / no URL"| Fallback["fall back to the discussion"]
    Extract --> Summarize["summarize<br/>(Workers AI via AI Gateway)"]
    Fallback --> Summarize
    Summarize --> Cache["JSON cache<br/>(Workers KV)"]
    Scores --> Cache
    Cache --> Feed["/feed (RSS 2.0)"]
    Cache --> Landing["/ (HTML landing)"]
```

It runs as a Cloudflare Worker. An hourly cron trigger refreshes the best list and saves the cache to KV as one JSON document; requests are rendered from that document.

Each cycle starts with one metadata sweep over the whole best list, which does two jobs. It **refreshes the score and comment count** on stories already cached — a story is summarized as it *enters* the list, so without this it would keep its entry-day figures forever and `?min_points` would filter on a stale number. And it **gates what gets summarized**: only stories that have reached `MIN_POINTS_TO_SUMMARIZE` (default `300`) are worth the LLM call. Anything below is left uncached and reconsidered next cycle, so it's picked up the moment it crosses — by which point its discussion has enough substance to summarize. Set the threshold to `0` to summarize everything that touches the list (~100/day); the default admits ~13/day.

A story that temporarily drops off the best list keeps its summary, so it isn't re-summarized when it bounces back; it's dropped once it's been off the list past the retention window (`OFFLIST_RETENTION_MS`). A hard ceiling (`MAX_CACHE_STORIES`) caps total cache size as a backstop — on-list stories are never evicted, the oldest off-list summaries go first.

Article text is extracted in tiers: a plain fetch + [Readability](https://github.com/mozilla/readability), then — only on a recoverable failure — a headless-browser render (Cloudflare Browser Rendering, within a daily time budget) for JS-heavy pages, and finally a discussion-only fallback. Stories stuck on the fallback are re-extracted on later cycles (a bounded self-healing pass), so a page that was transiently down or needs JS recovers without a manual nudge.

Summaries come from a [Workers AI](https://developers.cloudflare.com/workers-ai/) model, `deepseek-v4.1-flash-1017` by default, called through [AI Gateway](https://developers.cloudflare.com/ai-gateway/) over the Worker's AI binding, so **the Worker holds no API key**. An OpenAI or Anthropic model can be used instead, with its key stored in the gateway: see [docs/workers-migration.md](docs/workers-migration.md#summaries-ai-gateway-over-the-ai-binding).

### Endpoints

| Path | Description |
|---|---|
| `/feed` | RSS 2.0 feed (`?sort`, `?count`, `?min_points`). Also `/feed.xml`. |
| `/` | HTML landing page: usage + latest 5 stories, with a Newest/Top-by-points toggle (`?sort`). |
| `/healthz` | Liveness + cached story count. |
| `/status` | Last refresh time + duration, next-refresh ETA, cache size (total / on-list / off-list / cap), last prune + eviction counts, how many scores moved, how many new stories were held back (separately: below the points gate vs no metadata), last error, and a fallback breakdown (count/percent + tally by reason). |
| `/robots.txt` | Allow-all (it's a public feed). |

## Running locally

Requires [Bun](https://bun.sh), which runs the tests, the scripts and the preview server. CI uses the version in `.bun-version`.

```bash
bun install
bun run dev          # offline preview on :8000 (set PORT to change it)
bun run typecheck    # tsc, then `wrangler types` and tsc over src/worker
bun test
bun run worker:dev   # the real Worker, locally (wrangler dev)
```

`bun run dev` renders the page and feed from a committed sample cache (`fixtures/cache.sample.json`) and serves `public/`. It needs no network and no Cloudflare login, and never refreshes.

`bun run worker:dev` runs the Worker with a local KV. Its AI binding still calls the real Workers AI, so it needs a Cloudflare login and uses real quota.

### Configuration

Set these as `vars` in `wrangler.jsonc`:

| Var | Default | Purpose |
|---|---|---|
| `PUBLIC_URL` | `https://hn.rlew.io` | Canonical origin used in the feed's self-link and the landing page. |
| `MIN_POINTS_TO_SUMMARIZE` | `300` | Points a story needs before it is summarized. |
| `GATEWAY_PROVIDER` / `GATEWAY_MODEL` | `workers-ai` · `@cf/deepseek-ai/deepseek-v4.1-flash-1017` | Summary model. The provider can also be `openai` or `anthropic`. |
| `AI_GATEWAY_ID` | `default` | The AI Gateway that model calls go through. |
| `BROWSER_DAILY_BUDGET_MS` | `900000` | Browser Rendering time allowed per UTC day. `0` turns the tier off. |
| `EXTRA_HEAD_HTML` | none | Raw HTML added to the landing page's `<head>`, such as an analytics tag. Set it with `wrangler secret put EXTRA_HEAD_HTML` to keep it out of git. |

Everything else — concurrency, article-size caps, per-refresh cost cap, off-list retention, cache size cap, comment count — lives in [`src/config.ts`](src/config.ts).

## Project layout

```
src/worker/index.ts      Worker entry: serve requests from KV, refresh on the hourly cron
src/worker/store.ts      KV layout: the cache document and the refresh telemetry
src/worker/browser.ts    Browser Rendering extraction tier + daily time budget
src/worker/summarize.ts  model call through AI Gateway
src/worker/timeout.ts    time limit for the model and browser calls
src/config.ts            all checked-in tunables
src/hn.ts                Hacker News Firebase API client
src/extract.ts           article fetch (content-type/size guards) + Readability
src/charset.ts           page encoding: byte order mark, Content-Type, <meta>, else UTF-8
src/dom-linkedom.ts      linkedom DOM for Readability; HTML→text
src/summarize.ts         prompts and retry
src/cache.ts             cached-story types, prune and size cap
src/refresh.ts           refresh pipeline (bounded concurrency, fallback-retry pass)
src/routes.ts            request routing
src/feed.ts              RSS 2.0 rendering
src/page.ts              HTML landing page (+ OG/Twitter cards, RSS autodiscovery, canonical)
src/html.ts              shared rendering helpers (escaping, domain, stats)
scripts/dev.ts           offline preview server (`bun run dev`)
public/                  favicons + og.png social card (orange "AI" mark), served as static assets
fixtures/                sample cache and article pages for the preview and tests
tests/                   bun test; dom-jsdom.ts is the reference DOM for the extraction tests
wrangler.jsonc           Worker config: bindings, cron, vars, custom domain
```

## Deployment

A push to `main` deploys: CI (`.github/workflows/ci.yml`) runs the type-check, the tests and a dry-run build, then `wrangler deploy` with the Cloudflare secrets from the `production` environment. `hn.rlew.io` is a Workers Custom Domain.

To roll back, run `bunx wrangler rollback` or revert the PR. The cache in KV is separate from the code, so a rollback keeps every summary.

---

Story content © its respective authors; summaries are AI-generated and may contain errors.
