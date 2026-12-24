// Characterisation of one refresh cycle: what runRefresh() saves and reports today, seen
// only through its deps, the HN requests and refreshState.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import type { CachedStory } from "../src/cache.js";
import {
  COMMENTS_TO_FETCH,
  COMMENT_MAX_CHARS,
  CONCURRENCY_LIMIT,
  MAX_CACHE_STORIES,
  MAX_FALLBACK_RETRIES,
  MAX_FALLBACK_RETRIES_PER_CYCLE,
  MAX_NEW_PER_REFRESH,
  METADATA_CONCURRENCY,
  MIN_POINTS_TO_SUMMARIZE,
  OFFLIST_RETENTION_MS,
  SELFPOST_TEXT_MAX_CHARS,
} from "../src/config.js";
import { refreshState, runRefresh, type RefreshDeps } from "../src/refresh.js";
import { memoryDeps, stubHN } from "./refresh-helpers.js";

const NOW = Date.parse("2026-06-01T12:00:00Z");
const OLD = NOW - 60 * 60 * 1000; // when the cached stories were last touched

const realFetch = globalThis.fetch;
const initialState = { ...refreshState };
beforeEach(() => {
  setSystemTime(new Date(NOW)); // frozen: the clock moves only when a test moves it
  // Not what a fresh isolate starts with, so a counter the cycle forgets to write shows up.
  Object.assign(refreshState, {
    running: false,
    lastRefreshAt: OLD,
    lastDurationMs: -1,
    lastNewCount: -1,
    lastRecoveredCount: -1,
    lastPruned: -1,
    lastEvicted: -1,
    lastScoreUpdates: -1,
    lastGatedByPoints: -1,
    lastGatedNoMetadata: -1,
    lastDeferredByDeadline: -1,
    lastMetadataMisses: -1,
    lastError: "previous error",
    totalRefreshes: 7,
  });
});
afterEach(() => {
  setSystemTime();
  globalThis.fetch = realFetch;
  Object.assign(refreshState, initialState);
});

/** An HN item that clears the points gate. */
const item = (id: number, over: object = {}) => ({
  id, type: "story", title: `T${id}`, url: `https://${id}.test`,
  score: MIN_POINTS_TO_SUMMARIZE, by: `by${id}`, time: 1000 + id, descendants: id, ...over,
});
/** The same story as the cache holds it, with older figures. */
const cached = (id: number, over: Partial<CachedStory> = {}): CachedStory => ({
  id, title: `T${id}`, url: `https://${id}.test`, score: 1, by: `by${id}`, time: 1000 + id,
  descendants: 1, summary: `old ${id}`, isFallback: false, generatedAt: OLD, rank: 99,
  onList: true, lastSeenAt: OLD, ...over,
});
const fallback = (id: number, over: Partial<CachedStory> = {}) =>
  cached(id, { isFallback: true, fallbackReason: "timeout", ...over });

const byId = <T extends { id: number }>(...list: T[]): Record<string, T> =>
  Object.fromEntries(list.map((s) => [String(s.id), s]));
const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);
const urls = (ids: number[]) => ids.map((id) => `https://${id}.test`);

/** Run one cycle over `stories` with `items` on the best list, in that order. */
async function cycle(
  items: { id: number }[],
  stories: CachedStory[] = [],
  over: Partial<RefreshDeps> = {},
  others: Record<number, unknown> = {}, // comments, and overrides for listed items
) {
  const requested = stubHN(items.map((i) => i.id), { ...byId(...items), ...others });
  const m = memoryDeps(over, byId(...stories));
  await runRefresh(m.deps);
  return { m, requested, stories: m.saved.stories };
}

describe("cycle guards", () => {
  test("a call while a cycle is running does nothing", async () => {
    stubHN([1], byId(item(1)));
    const m = memoryDeps();
    const first = runRefresh(m.deps);
    expect(refreshState.running).toBe(true);
    await runRefresh(m.deps);
    expect(refreshState.running).toBe(true); // still the first cycle's
    await first;
    expect(refreshState.running).toBe(false);
    expect(m.saves).toBe(1);
    expect(refreshState.totalRefreshes).toBe(8);
  });

  test("an empty best list saves nothing and reports it", async () => {
    const before = { ...refreshState };
    const { m, requested } = await cycle([], [cached(1)]);
    expect(m.saves).toBe(0);
    expect(requested).toEqual([]);
    expect(refreshState).toEqual({
      ...before,
      lastDurationMs: 0,
      lastError: "best list empty — cycle skipped (transient)",
    });
  });

  const boom = async () => {
    throw new Error("boom");
  };
  test.each([
    ["loadCache", { loadCache: boom }, "boom"],
    ["saveCache", { saveCache: boom }, "boom"],
    ["a non-Error", { saveCache: () => Promise.reject("just text") }, "just text"],
  ])("%s failing is reported and leaves the last good telemetry", async (_name, over, message) => {
    const before = { ...refreshState };
    await cycle([item(1)], [], over);
    expect(refreshState).toEqual({ ...before, lastDurationMs: 0, lastError: message });
  });

  test("the best list failing is a failed cycle, not an empty list", async () => {
    stubHN(() => new Response("", { status: 500 }));
    const m = memoryDeps();
    await runRefresh(m.deps);
    expect(m.saves).toBe(0);
    expect(refreshState.lastError).toStartWith("HTTP 500");
    expect(refreshState.running).toBe(false);
  });

  test("a failed cycle leaves the object loadCache returned as it was", async () => {
    // One of everything a cycle changes: refreshed, recovered, taken off the list, pruned, added.
    const stories = byId(
      cached(1),
      fallback(2),
      cached(3),
      cached(4, { onList: false, lastSeenAt: 1 }),
    );
    const before = structuredClone(stories);
    stubHN([1, 2, 5], byId(item(1), item(2), item(5)));
    const m = memoryDeps(
      {
        saveCache: async (c) => {
          expect(Object.keys(c.stories)).toEqual(["1", "2", "3", "5"]);
          throw new Error("KV down");
        },
      },
      stories,
    );
    await runRefresh(m.deps);
    expect(refreshState.lastError).toBe("KV down");
    expect(stories).toEqual(before);
  });

  test("a successful cycle stamps the end time and clears the error", async () => {
    const { m } = await cycle([item(1)], [], {
      summarize: async () => (setSystemTime(new Date(NOW + 1234)), "s"),
    });
    expect(m.saves).toBe(1);
    expect(m.saved.updatedAt).toBe(NOW + 1234);
    expect(refreshState).toEqual({
      running: false,
      lastRefreshAt: NOW + 1234,
      lastDurationMs: 1234,
      lastNewCount: 1,
      lastRecoveredCount: 0,
      lastPruned: 0,
      lastEvicted: 0,
      lastScoreUpdates: 0,
      lastGatedByPoints: 0,
      lastGatedNoMetadata: 0,
      lastDeferredByDeadline: 0,
      lastMetadataMisses: 0,
      lastError: null,
      totalRefreshes: 8,
    });
  });
});

describe("marking cached stories", () => {
  test("on the list: rank, lastSeenAt, score and comments refreshed, summary kept", async () => {
    const { m, stories } = await cycle(
      [item(2, { score: 20, descendants: 5 }), item(1, { score: 0, descendants: 0 })],
      [cached(1), cached(2, { onList: false })], // 2 bounced back
    );
    expect(stories).toEqual(
      byId(
        cached(1, { rank: 1, lastSeenAt: NOW, score: 0, descendants: 0 }),
        cached(2, { rank: 0, lastSeenAt: NOW, score: 20, descendants: 5 }),
      ),
    );
    expect(m.inputs).toEqual([]);
  });

  test("off the list: marked, everything else kept, the retention clock started once", async () => {
    const legacy = cached(3);
    delete legacy.lastSeenAt;
    const { stories, requested } = await cycle([item(1)], [cached(1), cached(2), legacy]);
    expect(stories["2"]).toEqual(cached(2, { onList: false }));
    // Without lastSeenAt it would count as never seen and be pruned at once.
    expect(stories["3"]).toEqual(cached(3, { onList: false, lastSeenAt: NOW }));
    expect(requested).toEqual([1]);
    expect(refreshState.lastPruned).toBe(0);
  });

  test("a metadata miss keeps the last known figures, but the story is still seen", async () => {
    const { stories } = await cycle(
      [item(1), item(2), item(3)],
      [cached(1), cached(2), cached(3)],
      {},
      { 1: null, 2: item(2, { score: undefined }), 3: item(3, { descendants: undefined }) },
    );
    expect(stories["1"]).toEqual(cached(1, { rank: 0, lastSeenAt: NOW }));
    expect(stories["2"]).toMatchObject({ score: 1, descendants: 2 });
    expect(stories["3"]).toMatchObject({ score: MIN_POINTS_TO_SUMMARIZE, descendants: 1 });
    expect(refreshState.lastMetadataMisses).toBe(1);
  });

  test("lastScoreUpdates counts stories where either figure moved, once each", async () => {
    await cycle(
      [
        item(1, { score: 2, descendants: 1 }),
        item(2, { score: 1, descendants: 2 }),
        item(3, { score: 2, descendants: 2 }),
        item(4, { score: 1, descendants: 1 }),
        item(5),
      ],
      [cached(1), cached(2), cached(3), cached(4), cached(5)],
      {},
      { 5: null },
    );
    expect(refreshState.lastScoreUpdates).toBe(3);
  });

  test("a story past the retention window is pruned, unless it is back on the list", async () => {
    const lastSeenAt = NOW - OFFLIST_RETENTION_MS - 1;
    const { stories } = await cycle(
      [item(1)],
      [1, 2, 3].map((id) =>
        cached(id, { onList: false, lastSeenAt: id === 3 ? lastSeenAt + 1 : lastSeenAt }),
      ),
    );
    expect(Object.keys(stories)).toEqual(["1", "3"]);
    expect(refreshState.lastPruned).toBe(1);
  });
});

describe("choosing new stories", () => {
  test("the points gate, with its two reasons for holding a story back", async () => {
    const { stories } = await cycle(
      [
        item(1, { score: MIN_POINTS_TO_SUMMARIZE }),
        item(2, { score: MIN_POINTS_TO_SUMMARIZE - 1 }),
        item(3, { score: undefined }), // served without a score: "below", not "no metadata"
        item(4),
        item(5),
        item(6),
        item(7, { score: 1 }), // cached stories don't count as held back
        item(8),
      ],
      [cached(7), cached(8)],
      {},
      { 4: null, 5: null, 6: null, 8: null },
    );
    expect(Object.keys(stories)).toEqual(["1", "7", "8"]);
    expect(refreshState.lastNewCount).toBe(1);
    expect(refreshState.lastGatedByPoints).toBe(2);
    expect(refreshState.lastGatedNoMetadata).toBe(3);
    expect(refreshState.lastMetadataMisses).toBe(4);
  });

  test("the per-cycle cap takes the highest ranked, and the rest wait a cycle", async () => {
    const eligible = range(1, MAX_NEW_PER_REFRESH + 2).reverse(); // rank order isn't id order
    // Neither a cached story nor a gated one uses up a place.
    const list = [item(900), item(901, { score: 0 }), ...eligible.map((id) => item(id))];
    const { m } = await cycle(list, [cached(900)]);
    expect(m.extracted).toEqual(urls(eligible.slice(0, MAX_NEW_PER_REFRESH)));
    expect(refreshState.lastNewCount).toBe(MAX_NEW_PER_REFRESH);
    expect(m.saved.stories["2"]).toBeUndefined();

    m.extracted.length = 0;
    await runRefresh(m.deps);
    expect(m.extracted).toEqual(urls([2, 1]));
    expect(refreshState.lastNewCount).toBe(2);
  });

  test("the sweep, the summaries and the retries each run at their own concurrency", async () => {
    // Counts calls in flight; each stays open long enough for every free slot to fill.
    const gauge = () => {
      let open = 0;
      const g = {
        peak: 0,
        async hold<T>(value: T): Promise<T> {
          g.peak = Math.max(g.peak, ++open);
          await new Promise((r) => setImmediate(r));
          open--;
          return value;
        },
      };
      return g;
    };
    const sweep = gauge();
    const fresh = gauge();
    const retry = gauge();
    const count = METADATA_CONCURRENCY + 5;
    const ids = range(1, count);
    const isRetry = (url: string) => Number(url.match(/\d+/)![0]) <= MAX_FALLBACK_RETRIES_PER_CYCLE;
    await cycle(
      ids.map((id) => item(id)),
      range(1, MAX_FALLBACK_RETRIES_PER_CYCLE).map((id) => fallback(id)),
      {
        extractArticle: (url) =>
          isRetry(url)
            ? retry.hold({ ok: false, reason: "error" })
            : fresh.hold({ ok: true, text: "a" }),
      },
      Object.fromEntries(ids.map((id) => [id, () => sweep.hold(item(id))])),
    );
    expect(sweep.peak).toBe(METADATA_CONCURRENCY);
    expect(fresh.peak).toBe(CONCURRENCY_LIMIT);
    expect(retry.peak).toBe(CONCURRENCY_LIMIT);
  });
});

describe("summarizing a new story", () => {
  test("builds the entry from the sweep's copy of the item", async () => {
    const { m, requested, stories } = await cycle([item(9), item(1)], [cached(9)]);
    expect(stories["1"]).toEqual({
      id: 1, title: "T1", url: "https://1.test", score: MIN_POINTS_TO_SUMMARIZE, by: "by1",
      time: 1001, descendants: 1, summary: "summary of T1", isFallback: false,
      fallbackReason: undefined, generatedAt: NOW, rank: 1, onList: true, lastSeenAt: NOW,
    });
    expect(m.inputs).toEqual([
      { title: "T1", url: "https://1.test", articleText: "article", fallbackReason: undefined, commentsText: "" },
    ]);
    expect(requested).toEqual([9, 1]); // not fetched a second time
  });

  test("defaults for fields HN left out", async () => {
    const { stories } = await cycle([
      item(1, { by: undefined, time: undefined, descendants: undefined }),
    ]);
    expect(stories["1"]).toMatchObject({ by: "unknown", time: NOW / 1000, descendants: 0 });
  });

  test("a self-post's own text is the article, as text and cut to length", async () => {
    const { m, stories } = await cycle([
      item(1, { url: undefined, text: "<p>a &amp; b</p>" }),
      item(2, { url: undefined, text: "x".repeat(SELFPOST_TEXT_MAX_CHARS + 1) }),
    ]);
    expect(m.inputs.map((i) => i.articleText)).toEqual(["a & b", "x".repeat(SELFPOST_TEXT_MAX_CHARS)]);
    expect(m.extracted).toEqual([]);
    expect(stories["1"]).toMatchObject({ isFallback: false, fallbackReason: undefined });
  });

  test.each([
    ["no text", undefined],
    ["text that renders empty", "<p> </p>"],
  ])("a self-post with %s is a fallback that is never retried", async (_name, text) => {
    const { m, stories } = await cycle([item(1, { url: undefined, text })]);
    expect(m.inputs).toHaveLength(1);
    expect(m.inputs[0]!.articleText).toBeFalsy();
    expect(m.inputs[0]!.fallbackReason).toBe("self-post without text");
    expect(stories["1"]).toMatchObject({ isFallback: true, fallbackReason: "self-post without text" });
    expect(stories["1"]!.fallbackAttempts).toBeUndefined();
    expect(m.extracted).toEqual([]);
  });

  test("a failed extraction is a fallback carrying its reason", async () => {
    const { m, stories } = await cycle([item(1)], [], {
      extractArticle: async () => ({ ok: false, reason: "non-html" }),
    });
    expect(m.inputs).toEqual([
      { title: "T1", url: "https://1.test", articleText: undefined, fallbackReason: "non-html", commentsText: "" },
    ]);
    expect(stories["1"]).toMatchObject({ isFallback: true, fallbackReason: "non-html" });
    // Deliberate: the retry pass tries a new fallback again in the same cycle, which can
    // recover a brief failure before the story is published. It counts as the first of its
    // MAX_FALLBACK_RETRIES tries.
    expect(m.extracted).toEqual(["https://1.test", "https://1.test"]);
    expect(stories["1"]!.fallbackAttempts).toBe(1);
  });

  test("a brief failure is recovered in the same cycle", async () => {
    const results = [{ ok: false, reason: "timeout" }, { ok: true, text: "article" }] as const;
    let calls = 0;
    const { stories } = await cycle([item(1)], [], { extractArticle: async () => results[calls++]! });
    expect(calls).toBe(2);
    expect(stories["1"]).toMatchObject({ isFallback: false, fallbackReason: undefined, fallbackAttempts: 1 });
    expect(refreshState.lastNewCount).toBe(1);
    expect(refreshState.lastRecoveredCount).toBe(1);
  });

  test("comments: the first few, in order, as text, cut to length, blanks skipped", async () => {
    const kids = range(101, COMMENTS_TO_FETCH + 2);
    const texts: Record<number, unknown> = Object.fromEntries(
      kids.map((id) => [id, { id, type: "comment", text: `c${id}` }]),
    );
    texts[102] = { id: 102, text: "x", dead: true };
    texts[103] = { id: 103 };
    texts[104] = { id: 104, text: "<p> </p>" };
    texts[105] = { id: 105, text: "<i>" + "y".repeat(COMMENT_MAX_CHARS + 1) + "</i>" };
    const { m, requested } = await cycle([item(1, { kids })], [], {}, texts);
    const used = kids.slice(0, COMMENTS_TO_FETCH);
    expect(requested).toEqual([1, ...used]);
    expect(m.inputs[0]!.commentsText).toBe(
      ["- c101", `- ${"y".repeat(COMMENT_MAX_CHARS)}`, ...used.slice(5).map((id) => `- c${id}`)].join("\n"),
    );
  });

  test("one story failing is left out, and the rest of the cycle carries on", async () => {
    const { m, stories } = await cycle([item(1), item(2), item(3)], [], {
      summarize: async (i) => {
        if (i.title === "T2") throw new Error("model down");
        return "s";
      },
    });
    expect(Object.keys(stories)).toEqual(["1", "3"]);
    expect(m.saves).toBe(1);
    expect(refreshState.lastNewCount).toBe(2);
    expect(refreshState.lastError).toBeNull();
  });
});

describe("retrying fallbacks", () => {
  const fails = { extractArticle: async () => ({ ok: false, reason: "empty" }) as const };

  test("least tried first, then by rank, up to the per-cycle limit", async () => {
    // One more than fits. Ranks run against the ids, so neither ids nor cache order explains it.
    const ids = range(1, MAX_FALLBACK_RETRIES_PER_CYCLE + 1);
    const attempts: Record<number, number> = { 1: 2, 2: 1, 4: 0, 5: 1 }; // the rest have no counter yet
    const { m, stories } = await cycle(
      [...ids].reverse().map((id) => item(id)),
      ids.map((id) => fallback(id, { fallbackAttempts: attempts[id] })),
      fails,
    );
    const untried = ids.filter((id) => !attempts[id]).reverse();
    expect(m.extracted).toEqual(urls([...untried, 5, 2]));
    expect(ids.map((id) => stories[id]!.fallbackAttempts)).toEqual(
      ids.map((id) => (id === 1 ? 2 : (attempts[id] ?? 0) + 1)),
    );
  });

  test("skips stories out of tries, off the list, without a URL, or not fallbacks", async () => {
    const { m } = await cycle(
      [item(1), item(2), item(4), item(5)],
      [
        fallback(1, { fallbackAttempts: MAX_FALLBACK_RETRIES - 1 }),
        fallback(2, { fallbackAttempts: MAX_FALLBACK_RETRIES }),
        fallback(3),
        fallback(4, { url: undefined }),
        cached(5),
      ],
      fails,
    );
    expect(m.extracted).toEqual(urls([1]));
    expect(m.saved.stories["1"]!.fallbackAttempts).toBe(MAX_FALLBACK_RETRIES);
  });

  test("a failed attempt is counted and its reason recorded, nothing more", async () => {
    const { m, requested, stories } = await cycle([item(1)], [fallback(1)], fails);
    expect(stories["1"]).toEqual(
      fallback(1, {
        rank: 0, lastSeenAt: NOW, score: MIN_POINTS_TO_SUMMARIZE,
        fallbackAttempts: 1, fallbackReason: "empty",
      }),
    );
    expect(m.inputs).toEqual([]);
    expect(requested).toEqual([1]); // the sweep only
    expect(refreshState.lastRecoveredCount).toBe(0);
  });

  /** Serves the values in turn: the sweep's copy of an item, then the retry's own fetch. */
  const inTurn = (...values: unknown[]) => () => values.shift();

  test("a recovered story is summarized afresh with the item as it is now", async () => {
    const { m, stories } = await cycle(
      [item(1), item(2)],
      [fallback(1, { title: "Cached title", fallbackAttempts: 1 }), fallback(2)],
      {},
      {
        1: inTurn(item(1), item(1, { score: 500, descendants: 50, kids: [11] })),
        2: inTurn(item(2, { score: 7, descendants: 8 }), item(2, { score: undefined, descendants: undefined })),
        11: { id: 11, text: "new comment" },
      },
    );
    expect(stories["1"]).toEqual(
      cached(1, {
        title: "Cached title", rank: 0, lastSeenAt: NOW, score: 500, descendants: 50,
        summary: "summary of Cached title", fallbackReason: undefined, generatedAt: NOW,
        fallbackAttempts: 2,
      }),
    );
    expect(stories["2"]).toMatchObject({ isFallback: false, score: 7, descendants: 8 });
    expect(m.inputs.find((i) => i.url === "https://1.test")).toEqual({
      title: "Cached title", url: "https://1.test", articleText: "article", commentsText: "- new comment",
    });
    expect(refreshState.lastRecoveredCount).toBe(2);
    expect(refreshState.lastNewCount).toBe(0);
  });

  test("an item HN no longer serves is not summarized, but the attempt counts", async () => {
    const { m, stories } = await cycle([item(1)], [fallback(1)], {}, { 1: inTurn(item(1), null) });
    expect(m.inputs).toEqual([]);
    expect(stories["1"]).toMatchObject({
      summary: "old 1", isFallback: true, fallbackReason: "timeout", fallbackAttempts: 1,
    });
    expect(refreshState.lastRecoveredCount).toBe(0);
  });

  test("a summarizer failure leaves the story a fallback without failing the cycle", async () => {
    const { m, stories } = await cycle([item(1), item(2)], [fallback(1), fallback(2)], {
      summarize: async (i) => {
        if (i.title === "T1") throw new Error("model down");
        return "s";
      },
    });
    expect(stories["1"]).toMatchObject({
      summary: "old 1", isFallback: true, fallbackReason: "timeout", generatedAt: OLD, fallbackAttempts: 1,
    });
    expect(stories["2"]!.isFallback).toBe(false);
    expect(m.saves).toBe(1);
    expect(refreshState.lastRecoveredCount).toBe(1);
    expect(refreshState.lastError).toBeNull();
  });
});

describe("the deadline", () => {
  test("work still starts at the deadline itself", async () => {
    const { m } = await cycle([item(1), item(2)], [fallback(2)], { deadlineAt: NOW });
    expect(m.extracted).toEqual(urls([1, 2]));
    expect(refreshState.lastDeferredByDeadline).toBe(0);
  });

  test("passing it mid-cycle lets running stories finish and starts nothing else", async () => {
    const fresh = range(1, CONCURRENCY_LIMIT + 2);
    const { stories } = await cycle(
      [...fresh, 50].map((id) => item(id)),
      [fallback(50)],
      {
        deadlineAt: NOW,
        // Every running story has started by the time the first one is summarized.
        summarize: async () => (setSystemTime(new Date(NOW + 1)), "s"),
      },
    );
    expect(Object.keys(stories).map(Number)).toEqual([...fresh.slice(0, CONCURRENCY_LIMIT), 50]);
    expect(stories["50"]!.isFallback).toBe(true);
    expect(stories["50"]!.fallbackAttempts).toBeUndefined(); // not started, so no attempt used
    expect(refreshState.lastNewCount).toBe(CONCURRENCY_LIMIT);
    expect(refreshState.lastDeferredByDeadline).toBe(3); // two new stories and the retry
  });
});

test("the size cap counts this cycle's additions and evicts the oldest summaries", async () => {
  const offList = range(1000, MAX_CACHE_STORIES).map((id) =>
    cached(id, { onList: false, generatedAt: OLD + (id === 1007 ? -1 : id) }),
  );
  const { stories } = await cycle([item(1)], offList);
  expect(Object.keys(stories)).toHaveLength(MAX_CACHE_STORIES);
  expect(stories["1"]).toBeDefined();
  expect(stories["1007"]).toBeUndefined();
  expect(refreshState.lastEvicted).toBe(1);
});

test("MIN_POINTS_TO_SUMMARIZE=0 and FALLBACK_RETRY_ENABLED=false", () => {
  // config.ts reads the environment once, on import, so these need a process of their own.
  // At threshold 0 the gate admits a sweep miss, and the story is fetched again: 1 is
  // served the second time, 2 never is. 3 is a cached fallback that must not be retried.
  const script = `
    import { refreshState, runRefresh } from "./src/refresh.ts";
    import { memoryDeps, stubHN } from "./tests/refresh-helpers.ts";
    let misses = 1;
    const three = { id: 3, title: "T3", url: "https://3.test" };
    stubHN([1, 2, 3], {
      1: () => (misses-- > 0 ? null : { id: 1, title: "T1", url: "https://1.test" }),
      3: three,
    });
    const m = memoryDeps({}, { 3: { ...three, isFallback: true } });
    await runRefresh(m.deps);
    console.log(JSON.stringify({
      scores: Object.values(m.saved.stories).map((s) => [s.id, s.score]),
      extracted: m.extracted,
      state: refreshState,
    }));`;
  const run = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: `${import.meta.dir}/..`,
    env: { ...process.env, MIN_POINTS_TO_SUMMARIZE: "0", FALLBACK_RETRY_ENABLED: "false" },
  });
  expect(run.stderr.toString()).toBe("");
  const out = JSON.parse(run.stdout.toString().trim().split("\n").at(-1)!);
  expect(out.scores[0]).toEqual([1, 0]);
  expect(out.scores).toHaveLength(2);
  expect(out.extracted).toEqual(["https://1.test"]);
  expect(out.state).toMatchObject({
    lastNewCount: 1, lastGatedByPoints: 0, lastGatedNoMetadata: 0, lastMetadataMisses: 2, lastError: null,
  });
});
