// The Worker's entry point (src/worker/index.ts) and KV layout (src/worker/store.ts): what
// each handler reads, writes and wires together. The pipeline itself is tested elsewhere.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { getStories, type CacheFile } from "../src/cache.js";
import {
  BROWSER_DAILY_BUDGET_MS,
  CACHE_VERSION,
  GATEWAY_MODEL,
  WORKER_RUN_BUDGET_MS,
} from "../src/config.js";
import { refreshState, type RefreshState } from "../src/refresh.js";
import { route } from "../src/routes.js";
import worker from "../src/worker/index.js";
import { stubEnv, stubFetch, stubKV } from "./worker-env.js";

const sample = JSON.parse(
  readFileSync(new URL("../fixtures/cache.sample.json", import.meta.url), "utf8"),
) as CacheFile;

// refreshState is shared by everything that imports refresh.ts: start each test as a fresh
// isolate would, and put back whatever was there.
const FRESH: RefreshState = {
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
const realFetch = globalThis.fetch;
let before: RefreshState;
beforeEach(() => {
  before = { ...refreshState };
  Object.assign(refreshState, FRESH);
  stubFetch();
});
afterEach(() => {
  Object.assign(refreshState, before);
  globalThis.fetch = realFetch;
  delete process.env.EXTRA_HEAD_HTML;
});

const today = () => new Date().toISOString().slice(0, 10);

describe("fetch()", () => {
  const get = (kv: ReturnType<typeof stubKV>, path: string): Promise<Response> =>
    worker.fetch!(new Request(`https://hn.rlew.io${path}`) as any, stubEnv(kv).env, {} as any) as any;

  test("serves the routes over the KV cache", async () => {
    process.env.EXTRA_HEAD_HTML = "<meta name=x-test>";
    const kv = stubKV({ cache: sample });
    for (const path of ["/", "/feed?sort=points&count=5", "/healthz", "/nope"]) {
      const expected = route(new URL(`https://hn.rlew.io${path}`), {
        stories: getStories(sample),
        updatedAt: sample.updatedAt,
        state: FRESH,
        summaryModel: GATEWAY_MODEL.replace("@cf/", ""),
        extraHeadHtml: "<meta name=x-test>",
      });
      const res = await get(kv, path);
      expect(res.status).toBe(expected.status);
      expect(Object.fromEntries(res.headers)).toEqual(expected.headers);
      expect(await res.text()).toBe(expected.body);
    }
  });

  test("reads the telemetry for /status only", async () => {
    const kv = stubKV({
      cache: sample,
      status: { state: { ...FRESH, totalRefreshes: 41 }, browser: { day: "", msUsed: 0 } },
    });
    await get(kv, "/");
    await get(kv, "/feed");
    expect(kv.reads).toEqual(["cache", "cache"]);
    const body = await (await get(kv, "/status")).json();
    expect(kv.reads.slice(2).sort()).toEqual(["cache", "status"]);
    expect(body.totalRefreshes).toBe(41);
    expect(body.cachedStories).toBe(getStories(sample).length);
  });

  test("an empty KV is a warming-up feed and a working /status", async () => {
    const kv = stubKV();
    expect(await (await get(kv, "/")).text()).not.toContain("1970"); // never refreshed
    expect((await get(kv, "/feed")).status).toBe(503);
    const status = await get(kv, "/status");
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ cachedStories: 0, lastRefreshAt: null, totalRefreshes: 0 });
  });

  test.each([
    ["another version", { ...sample, version: CACHE_VERSION + 1 }],
    ["no stories", { version: CACHE_VERSION, updatedAt: 1 }],
  ])("a stored cache with %s reads as empty", async (_name, cache) => {
    const body = await (await get(stubKV({ cache }), "/healthz")).json();
    expect(body.cachedStories).toBe(0);
  });
});

describe("scheduled()", () => {
  const run = async (kv: ReturnType<typeof stubKV>) => {
    const stubs = stubEnv(kv);
    await worker.scheduled!({} as any, stubs.env, {} as any);
    return stubs;
  };

  test("the first run saves the stories and the telemetry", async () => {
    const kv = stubKV();
    const { prompts, rendered } = await run(kv);
    expect(kv.writes).toEqual(["cache", "status"]);

    const cache = kv.peek("cache") as CacheFile;
    expect(cache.version).toBe(CACHE_VERSION);
    expect(getStories(cache).map((s) => [s.id, s.summary, s.isFallback])).toEqual([
      [1, "A summary.", false],
      [2, "A summary.", false],
    ]);
    // One went through the browser tier, the other through the plain fetch, and the
    // comment was turned into text.
    expect(rendered).toEqual(["https://blocked.test/1"]);
    const prompt = (title: string) => prompts.find((p) => p.includes(`Story title: ${title}`));
    expect(prompt("One")).toContain("Rendered text.");
    expect(prompt("One")).toContain("- nice & tidy");
    expect(prompt("Two")).toContain("Plain text.");

    const status = kv.peek("status");
    expect(status.state).toMatchObject({ running: false, lastNewCount: 2, totalRefreshes: 1, lastError: null });
    expect(status.browser).toEqual({ day: today(), msUsed: 900 });
  });

  test("carries the counters and the browser budget over from the last run", async () => {
    const kv = stubKV({
      status: { state: { ...FRESH, totalRefreshes: 41 }, browser: { day: today(), msUsed: 5000 } },
    });
    await run(kv);
    expect(kv.peek("status").state.totalRefreshes).toBe(42);
    expect(kv.peek("status").browser).toEqual({ day: today(), msUsed: 5900 });
  });

  test("a browser budget spent by earlier runs keeps the tier off", async () => {
    const browser = { day: today(), msUsed: BROWSER_DAILY_BUDGET_MS };
    const kv = stubKV({ status: { state: FRESH, browser } });
    const { rendered } = await run(kv);
    expect(rendered).toEqual([]);
    expect(kv.peek("cache").stories["1"].isFallback).toBe(true);
    expect(kv.peek("status").browser).toEqual(browser);
  });

  test("keeps the stories already in KV", async () => {
    const kept = { ...getStories(sample)[0]!, id: 2, summary: "Kept." };
    const kv = stubKV({ cache: { version: CACHE_VERSION, updatedAt: 1, stories: { 2: kept } } });
    const { prompts } = await run(kv);
    expect(kv.peek("cache").stories["2"].summary).toBe("Kept.");
    expect(prompts.length).toBe(1); // only story 1 was new
  });

  test.each([
    ["in KV", { status: { state: { ...FRESH, running: true }, browser: { day: "", msUsed: 0 } } }],
    ["in the isolate", {}],
  ])("a stale running flag left %s doesn't block the run", async (where, initial) => {
    refreshState.running = where === "in the isolate";
    const kv = stubKV(initial);
    await run(kv);
    expect(kv.writes).toEqual(["cache", "status"]);
    expect(kv.peek("status").state).toMatchObject({ running: false, totalRefreshes: 1 });
  });

  test.each([
    ["the best list fails", () => new Response("", { status: 500 }), "HTTP 500"],
    ["the best list is empty", () => Response.json([]), "best list empty"],
  ])("when %s, the status is saved and the cache is left alone", async (_name, best, error) => {
    stubFetch(best);
    const kv = stubKV({
      cache: sample,
      status: {
        state: { ...FRESH, totalRefreshes: 41, lastRefreshAt: 1000 },
        browser: { day: today(), msUsed: 5000 },
      },
    });
    await run(kv);
    expect(kv.writes).toEqual(["status"]);
    expect(kv.peek("cache")).toEqual(sample);
    const { state, browser } = kv.peek("status");
    expect(state).toMatchObject({ running: false, totalRefreshes: 41, lastRefreshAt: 1000 });
    expect(state.lastError).toContain(error);
    expect(browser).toEqual({ day: today(), msUsed: 5000 });
  });

  test("when the cache can't be saved, the status still says so", async () => {
    const kv = stubKV();
    const put = kv.put;
    kv.put = async (key, value) => {
      if (key === "cache") throw new Error("KV put failed");
      return put(key, value);
    };
    await run(kv);
    expect(kv.peek("status").state).toMatchObject({ lastError: "KV put failed", totalRefreshes: 0 });
  });

  test.each([
    ["just before", 0, 2],
    ["just after", 1, 0],
  ])("%s the run budget is spent, %p ms over, %p stories start", async (_name, over, started) => {
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      stubFetch(() => {
        now += WORKER_RUN_BUDGET_MS + over;
        return Response.json([1, 2]);
      });
      const kv = stubKV();
      await run(kv);
      expect(Object.keys(kv.peek("cache").stories).length).toBe(started);
      expect(kv.peek("status").state.lastDeferredByDeadline).toBe(2 - started);
    } finally {
      clock.mockRestore();
    }
  });

  test("BROWSER_DAILY_BUDGET_MS=0 turns the browser tier off", () => {
    // config.ts reads process.env once, on import, so this needs its own process.
    const code = `
      import worker from "./src/worker/index.ts";
      import { stubEnv, stubFetch, stubKV } from "./tests/worker-env.ts";
      stubFetch();
      const kv = stubKV();
      const { env, rendered } = stubEnv(kv);
      console.log = () => {};
      await worker.scheduled({}, env, {});
      await worker.scheduled({}, env, {}); // retries the fallback the first run cached
      const { isFallback, fallbackAttempts } = kv.peek("cache").stories["1"];
      process.stdout.write(JSON.stringify({ rendered, isFallback, fallbackAttempts }));
    `;
    const child = Bun.spawnSync([process.execPath, "-e", code], {
      cwd: `${import.meta.dir}/..`,
      env: { ...process.env, BROWSER_DAILY_BUDGET_MS: "0" },
    });
    // The retry pass counted its attempt: off is "no browser tier", not "skipped for now".
    expect(JSON.parse(child.stdout.toString())).toEqual({
      rendered: [],
      isFallback: true,
      fallbackAttempts: 1,
    });
  });
});
