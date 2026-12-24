// The Worker's own pieces: the gateway provider seam, the Browser Rendering budget, and
// the shared refresh pipeline driven through injected deps (as the cron does).
import { afterEach, describe, expect, test } from "bun:test";
import type { CacheFile } from "../src/cache.js";
import {
  ARTICLE_FETCH_TIMEOUT_MS,
  BROWSER_CALL_TIMEOUT_MS,
  BROWSER_CONCURRENCY,
  BROWSER_TIMEOUT_MS,
  CONCURRENCY_LIMIT,
  MIN_POINTS_TO_SUMMARIZE,
  MODEL_TIMEOUT_MS,
  RETRY_ATTEMPTS,
  RETRY_BASE_DELAY_MS,
  WORKER_RUN_BUDGET_MS,
} from "../src/config.js";
import { htmlToArticleText, htmlToText } from "../src/dom-linkedom.js";
import { extractArticleTextTiered } from "../src/extract.js";
import { refreshState, runRefresh, type RefreshDeps } from "../src/refresh.js";
import { browserRenderer, type BrowserBudget } from "../src/worker/browser.js";
import { gatewayModelId, gatewaySummarizer, responseText } from "../src/worker/summarize.js";

const hang = () => new Promise<never>(() => {});
const input = { title: "T", url: "https://x.test", articleText: "body", commentsText: "" };

describe("gateway summarizer", () => {
  test("model ids per provider", () => {
    expect(gatewayModelId("workers-ai", "@cf/a/b")).toBe("@cf/a/b");
    expect(gatewayModelId("openai", "gpt-x")).toBe("openai/gpt-x");
    expect(gatewayModelId("anthropic", "claude-y")).toBe("anthropic/claude-y");
  });

  test("response shapes", () => {
    expect(responseText({ response: " a " })).toBe("a");
    expect(responseText({ choices: [{ message: { content: " b" } }] })).toBe("b");
    expect(responseText({ content: [{ type: "text", text: "c" }, { type: "thinking" }] })).toBe("c");
    expect(responseText(null)).toBe("");
  });

  test("workers-ai call: system + user prompt, cap, gateway, no cache", async () => {
    const calls: any[] = [];
    const s = gatewaySummarizer(
      { run: async (...a: any[]) => (calls.push(a), { response: "ok" }) },
      "workers-ai",
      "@cf/m",
    );
    expect(await s(input)).toBe("ok");
    const [model, inputs, opts] = calls[0];
    expect(model).toBe("@cf/m");
    expect(inputs.messages.map((m: any) => m.role)).toEqual(["system", "user"]);
    expect(inputs.messages[1].content).toContain("ARTICLE TEXT");
    expect(inputs.max_tokens).toBeGreaterThan(0);
    expect(opts.gateway.skipCache).toBe(true);
    expect(typeof opts.gateway.id).toBe("string");
  });

  test("third-party call sends no max_tokens", async () => {
    const calls: any[] = [];
    const s = gatewaySummarizer(
      { run: async (...a: any[]) => (calls.push(a), { choices: [{ message: { content: "ok" } }] }) },
      "openai",
      "gpt-x",
    );
    await s(input);
    expect(calls[0][0]).toBe("openai/gpt-x");
    expect("max_tokens" in calls[0][1]).toBe(false);
  });

  test("a hung call is cancelled and retried", async () => {
    const signals: AbortSignal[] = [];
    const s = gatewaySummarizer(
      {
        run: (_model, _inputs, opts) => {
          signals.push(opts.signal!);
          return signals.length === 1 ? hang() : Promise.resolve({ response: "ok" });
        },
      },
      "workers-ai",
      "@cf/m",
      20,
      1,
    );
    expect(await s(input)).toBe("ok");
    expect(signals.map((x) => x.aborted)).toEqual([true, false]);
    await Bun.sleep(40);
    expect(signals[1]!.aborted).toBe(false); // the finished call's timer is gone
  });

  test("every failure is retried, and the last error is the one thrown", async () => {
    // What AI.run throws for a bad model ID, then an empty answer, then a busy model.
    const answers = [
      () => Promise.reject(new Error("3042: Invalid model ID")),
      () => Promise.resolve({ response: "" }),
      () => Promise.reject(new Error("3040: Capacity temporarily exceeded")),
    ];
    const attempt = (order: typeof answers) => {
      let calls = 0;
      const s = gatewaySummarizer({ run: () => order[calls++]!() }, "workers-ai", "@cf/m", 1000, 1);
      return s(input).catch((e: Error) => [e.message, calls]);
    };
    expect(answers.length).toBe(RETRY_ATTEMPTS);
    expect(await attempt(answers)).toEqual(["3040: Capacity temporarily exceeded", 3]);
    expect(await attempt(answers.toReversed())).toEqual(["3042: Invalid model ID", 3]);
    expect(await attempt([answers[0]!, answers[2]!, answers[1]!])).toEqual(["@cf/m returned empty content", 3]);
  });

  test("gives up when every attempt hangs", async () => {
    let calls = 0;
    const s = gatewaySummarizer({ run: () => (calls++, hang()) }, "workers-ai", "@cf/m", 5, 1);
    // Not `rejects`: Bun blocks on it, so a promise that never settles would hang the run.
    const err = await s(input).catch((e: Error) => e.message);
    expect(err).toBe("@cf/m timed out after 5 ms");
    expect(calls).toBe(RETRY_ATTEMPTS);
  });
});

describe("browser renderer budget", () => {
  const html = "<html><body><article><p>" + "Rendered paragraph text. ".repeat(40) + "</p></article></body></html>";
  const ok = (ms: string) =>
    new Response(JSON.stringify({ success: true, result: html }), {
      headers: { "content-type": "application/json", "x-browser-ms-used": ms },
    });

  test("renders, counts browser time, stops at the budget, resets next day", async () => {
    let now = Date.parse("2026-10-25T10:00:00Z");
    let calls = 0;
    const budget: BrowserBudget = { day: "", msUsed: 0 };
    const render = browserRenderer(
      { quickAction: async () => (calls++, ok("6000")) },
      budget,
      10_000,
      () => now,
    );
    expect((await render("https://a.test")).ok).toBe(true);
    expect(budget).toEqual({ day: "2026-10-25", msUsed: 6000 });
    expect((await render("https://b.test")).ok).toBe(true); // 6000 < 10000, so allowed
    expect((await render("https://c.test")).ok).toBe(false); // 12000 >= budget
    expect(calls).toBe(2);
    now += 24 * 60 * 60 * 1000;
    expect((await render("https://d.test")).ok).toBe(true);
    expect(budget).toEqual({ day: "2026-10-26", msUsed: 6000 });
  });

  test("a response without the usage header is charged the timeout", async () => {
    const budget: BrowserBudget = { day: "", msUsed: 0 };
    const render = browserRenderer(
      { quickAction: async () => new Response("{}", { status: 503 }) },
      budget,
    );
    expect(await render("https://a.test")).toEqual({ ok: false, reason: "error" });
    expect(budget.msUsed).toBe(BROWSER_TIMEOUT_MS);
  });

  test("errors fail cleanly and still count time", async () => {
    const budget: BrowserBudget = { day: "", msUsed: 0 };
    const render = browserRenderer(
      { quickAction: async () => new Response("{}", { status: 422, headers: { "x-browser-ms-used": "900" } }) },
      budget,
    );
    expect(await render("https://a.test")).toEqual({ ok: false, reason: "error" });
    expect(budget.msUsed).toBe(900);
  });

  test("Cloudflare is told to give up before the call timeout", async () => {
    let actionTimeout = 0;
    const render = browserRenderer(
      {
        quickAction: async (_action, options) => (
          (actionTimeout = options.actionTimeout ?? Infinity), ok("900")
        ),
      },
      { day: "", msUsed: 0 },
    );
    await render("https://a.test");
    expect(actionTimeout).toBeGreaterThan(BROWSER_TIMEOUT_MS);
    expect(actionTimeout).toBeLessThanOrEqual(BROWSER_CALL_TIMEOUT_MS - 5_000);
  });

  test("a hung render is charged the call timeout and turns the tier off for the run", async () => {
    let calls = 0;
    const budget: BrowserBudget = { day: "", msUsed: 0 };
    const render = browserRenderer(
      { quickAction: () => (calls++, hang()) },
      budget,
      60_000,
      Date.now,
      5,
    );
    // Two run at once (BROWSER_CONCURRENCY); the third was queued behind them.
    const results = await Promise.all(["a", "b", "c"].map((h) => render(`https://${h}.test`)));
    const failed = { ok: false as const, reason: "error" as const };
    const skipped = { ...failed, renderSkipped: true as const };
    expect(results).toEqual([failed, failed, skipped]);
    expect(await render("https://d.test")).toEqual(skipped);
    expect(calls).toBe(2);
    expect(budget.msUsed).toBe(2 * 5);
  });

  test("a body that never ends is cancelled, and charged what the header says", async () => {
    let cancelled = false;
    let calls = 0;
    const budget: BrowserBudget = { day: "", msUsed: 0 };
    const stalled = new ReadableStream({ cancel: () => void (cancelled = true) });
    const render = browserRenderer(
      {
        quickAction: async () => (
          calls++, new Response(stalled, { headers: { "x-browser-ms-used": "900" } })
        ),
      },
      budget,
      60_000,
      Date.now,
      5,
    );
    expect(await render("https://a.test")).toEqual({ ok: false, reason: "error" });
    expect((await render("https://b.test")).ok).toBe(false);
    expect(calls).toBe(1);
    expect(cancelled).toBe(true);
    expect(budget.msUsed).toBe(900);
  });

  test("a response that arrives after the timeout is cancelled and not charged again", async () => {
    let cancelled = false;
    const budget: BrowserBudget = { day: "", msUsed: 0 };
    const late = new Response(new ReadableStream({ cancel: () => void (cancelled = true) }), {
      headers: { "x-browser-ms-used": "900" },
    });
    const render = browserRenderer(
      { quickAction: () => Bun.sleep(20).then(() => late) },
      budget,
      60_000,
      Date.now,
      5,
    );
    expect(await render("https://a.test")).toEqual({ ok: false, reason: "error" });
    await Bun.sleep(40);
    expect(cancelled).toBe(true);
    expect(budget.msUsed).toBe(5);
  });
});

describe("refresh pipeline with Worker-style deps", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // Best list of 4: two above the points gate, one below, one HN won't serve.
  const items: Record<number, object | null> = {
    1: { id: 1, type: "story", title: "One", url: "https://one.test", score: MIN_POINTS_TO_SUMMARIZE + 50, by: "a", time: 1, descendants: 2, kids: [11] },
    2: { id: 2, type: "story", title: "Two", text: "<p>self post</p>", score: MIN_POINTS_TO_SUMMARIZE, by: "b", time: 2, descendants: 0 },
    3: { id: 3, type: "story", title: "Three", url: "https://three.test", score: MIN_POINTS_TO_SUMMARIZE - 1, by: "c", time: 3, descendants: 0 },
    4: null,
    11: { id: 11, type: "comment", text: "nice &amp; tidy" },
  };
  function stubHN() {
    globalThis.fetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith("/beststories.json")) return Response.json([1, 2, 3, 4]);
      const id = Number(u.match(/item\/(\d+)\.json/)?.[1]);
      return Response.json(items[id] ?? null);
    }) as typeof fetch;
  }

  function memoryDeps(over: Partial<RefreshDeps> = {}) {
    let saved: CacheFile = { version: 1, updatedAt: 0, stories: {} };
    const prompts: string[] = [];
    const deps: RefreshDeps = {
      loadCache: async () => saved,
      saveCache: async (c) => {
        saved = c;
      },
      extractArticle: async () => ({ ok: true, text: "article" }),
      htmlToText,
      summarize: async (i) => (prompts.push(i.commentsText), `summary of ${i.title}`),
      ...over,
    };
    return { deps, prompts, get saved() { return saved; } };
  }

  test("gates by points, summarizes, saves", async () => {
    stubHN();
    const m = memoryDeps();
    await runRefresh(m.deps);
    expect(Object.keys(m.saved.stories).sort()).toEqual(["1", "2"]);
    expect(m.saved.stories["1"]!.summary).toBe("summary of One");
    expect(m.saved.stories["2"]!.isFallback).toBe(false); // self-post text counts as the article
    expect(m.prompts).toContain("- nice & tidy");
    expect(refreshState.lastGatedByPoints).toBe(1);
    expect(refreshState.lastGatedNoMetadata).toBe(1);
    expect(refreshState.lastError).toBeNull();
  });

  test("past the deadline nothing new starts, and the cache is still saved", async () => {
    stubHN();
    const m = memoryDeps({ deadlineAt: Date.now() - 1 });
    await runRefresh(m.deps);
    expect(m.saved.stories).toEqual({});
    expect(m.saved.updatedAt).toBeGreaterThan(0);
    expect(refreshState.lastDeferredByDeadline).toBe(2);
  });

  test("a story whose model calls all hang is left for the next cycle, and the rest are saved", async () => {
    stubHN();
    const summarize = gatewaySummarizer(
      {
        run: (_model, inputs) =>
          JSON.stringify(inputs).includes("Story title: One")
            ? hang()
            : Promise.resolve({ response: "ok" }),
      },
      "workers-ai",
      "@cf/m",
      5,
      1,
    );
    const m = memoryDeps({ summarize });
    await runRefresh(m.deps);
    expect(Object.keys(m.saved.stories)).toEqual(["2"]);
    expect(refreshState.lastError).toBeNull();
  });

  describe("a fallback retry and its attempt budget", () => {
    const failed = async () => new Response("{}", { status: 422, headers: { "x-browser-ms-used": "900" } });
    const renderer = (quickAction: () => Promise<Response>, budgetMs = 60_000) =>
      browserRenderer({ quickAction }, { day: "", msUsed: 0 }, budgetMs, Date.now, 5);
    test.each([
      // Not tried, so free. The hang happens on the first extraction, before the retry pass.
      ["tier off after a hang", renderer(hang), 503, 0],
      ["over the daily budget", renderer(failed, 0), 503, 0],
      // Tried as far as this story ever will be, so counted.
      ["the browser ran and failed", renderer(failed), 503, 1],
      ["not something a browser can fix", renderer(failed, 0), 200, 1],
      ["no browser tier", undefined, 503, 1],
    ])("%s", async (_name, render, status, attempts) => {
      stubHN();
      const hn = globalThis.fetch;
      globalThis.fetch = (async (url: string | URL) =>
        String(url).startsWith("https://one.test")
          ? new Response("x", { status, headers: { "content-type": "application/pdf" } })
          : hn(url)) as typeof fetch;
      const m = memoryDeps({
        extractArticle: (url) => extractArticleTextTiered(url, htmlToArticleText, render),
      });
      await runRefresh(m.deps);
      const story = m.saved.stories["1"]!;
      expect(story.isFallback).toBe(true);
      expect(story.fallbackAttempts).toBe(attempts);
      expect(story.fallbackReason).toBe(status === 200 ? "non-html" : "error");
    });
  });

  test("a story started at the deadline finishes inside the cron's 15 minutes", () => {
    const hn = 10_000 + 8_000; // the item, then its comments (src/hn.ts)
    const article = 2 * ARTICLE_FETCH_TIMEOUT_MS; // HEAD, then GET
    const browser = Math.ceil(CONCURRENCY_LIMIT / BROWSER_CONCURRENCY) * BROWSER_CALL_TIMEOUT_MS;
    const model = RETRY_ATTEMPTS * MODEL_TIMEOUT_MS + RETRY_BASE_DELAY_MS * (2 ** (RETRY_ATTEMPTS - 1) - 1);
    const worst = hn + article + browser + model;
    expect(worst).toBe(384_000);
    expect(WORKER_RUN_BUDGET_MS + worst).toBeLessThan(15 * 60 * 1000 - 30_000); // 30 s to save
  });

  test("a fallback is retried and recovered on the next cycle", async () => {
    stubHN();
    let extractOk = false;
    const m = memoryDeps({
      extractArticle: async () =>
        extractOk ? { ok: true, text: "article" } : { ok: false, reason: "timeout" },
    });
    await runRefresh(m.deps);
    expect(m.saved.stories["1"]!.isFallback).toBe(true);
    extractOk = true;
    await runRefresh(m.deps);
    expect(m.saved.stories["1"]!.isFallback).toBe(false);
    expect(refreshState.lastRecoveredCount).toBe(1);
  });
});

describe("config from Worker variables", () => {
  // config.ts reads process.env once, on import, so each case needs its own process.
  test.each([
    ["20s", "two", [20_000, 50_000, 2]],
    ["0", "0", [20_000, 50_000, 2]],
    ["", "", [20_000, 50_000, 2]],
    ["10000", "1", [10_000, 40_000, 1]],
  ])("BROWSER_TIMEOUT_MS=%p BROWSER_CONCURRENCY=%p", (timeout, concurrency, expected) => {
    const code =
      'import * as c from "./src/config.ts";' +
      "console.log(JSON.stringify([c.BROWSER_TIMEOUT_MS, c.BROWSER_CALL_TIMEOUT_MS, c.BROWSER_CONCURRENCY]))";
    const run = Bun.spawnSync([process.execPath, "-e", code], {
      cwd: `${import.meta.dir}/..`,
      env: { ...process.env, BROWSER_TIMEOUT_MS: timeout, BROWSER_CONCURRENCY: concurrency },
    });
    expect(JSON.parse(run.stdout.toString())).toEqual(expected);
  });
});
