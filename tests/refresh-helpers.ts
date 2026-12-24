// Stubs for driving runRefresh() without a network or a platform, shared by
// refresh.test.ts and worker.test.ts.
import type { CachedStory, CacheFile } from "../src/cache.js";
import { htmlToText } from "../src/dom-linkedom.js";
import type { RefreshDeps } from "../src/refresh.js";
import type { SummarizeInput } from "../src/summarize.js";

/**
 * Replace global fetch with a fake HN API; the caller restores it. Values are served as
 * JSON, except that a function is called on each request and a Response is served as is.
 * Unlisted items are null, as HN does it. Returns the item ids requested, in order.
 */
export function stubHN(best: unknown, items: Record<number, unknown> = {}): number[] {
  const requested: number[] = [];
  const serve = async (value: unknown) => {
    const v = typeof value === "function" ? await value() : value;
    return v instanceof Response ? v : Response.json(v ?? null);
  };
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u.endsWith("/beststories.json")) return serve(best);
    const id = Number(u.match(/item\/(\d+)\.json$/)?.[1]);
    requested.push(id);
    return serve(items[id]);
  }) as typeof fetch;
  return requested;
}

/** Deps over an in-memory cache, recording what was extracted, summarized and saved. */
export function memoryDeps(
  over: Partial<RefreshDeps> = {},
  stories: Record<string, CachedStory> = {},
) {
  let saved: CacheFile = { version: 1, updatedAt: 0, stories };
  let saves = 0;
  const extracted: string[] = [];
  const inputs: SummarizeInput[] = [];
  const { extractArticle, summarize } = over;
  const deps: RefreshDeps = {
    loadCache: async () => saved,
    saveCache: async (c) => {
      saved = c;
      saves++;
    },
    htmlToText,
    ...over,
    extractArticle: async (url) => {
      extracted.push(url);
      return extractArticle ? extractArticle(url) : { ok: true, text: "article" };
    },
    summarize: async (i) => {
      inputs.push(i);
      return summarize ? summarize(i) : `summary of ${i.title}`;
    },
  };
  return {
    deps,
    extracted,
    inputs,
    get saved() { return saved; },
    get saves() { return saves; },
  };
}
