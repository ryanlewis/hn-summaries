// The Worker's browser tier: Cloudflare Browser Rendering's /content Quick Action
// renders the page, and the rendered HTML goes through the same Readability path as the
// fetch tier. Reached only for fetch failures a renderer can plausibly recover (see
// extractArticleTextTiered), under its own concurrency cap and a daily time budget that
// keeps usage inside the plan's included browser hours.
import pLimit from "p-limit";
import {
  BROWSER_ACTION_TIMEOUT_MS,
  BROWSER_CALL_TIMEOUT_MS,
  BROWSER_CONCURRENCY,
  BROWSER_DAILY_BUDGET_MS,
  BROWSER_TIMEOUT_MS,
} from "../config.js";
import { htmlToArticleText } from "../dom-linkedom.js";
import type { ExtractionResult, RenderArticle } from "../extract.js";
import { TimeoutError, withTimeout } from "./timeout.js";

/** Browser time used on one UTC day. Persisted with the refresh telemetry in KV. */
export interface BrowserBudget {
  day: string; // YYYY-MM-DD (UTC)
  msUsed: number;
}

// The parts of the BrowserRun binding this tier uses (a stub in tests).
export interface ContentRenderer {
  quickAction(action: "content", options: BrowserRunContentOptions): Promise<Response>;
}

const FAILED: ExtractionResult = { ok: false, reason: "error" };
const SKIPPED: ExtractionResult = { ok: false, reason: "error", renderSkipped: true };

/**
 * Read a body, cancelling it when `signal` aborts. json() can't be interrupted, and in
 * workerd pipeThrough()'s signal leaves the connection of a stalled body open.
 */
async function readText(body: ReadableStream, signal: AbortSignal): Promise<string> {
  const reader = body.getReader();
  signal.addEventListener("abort", () => void reader.cancel().catch(() => {}));
  const decoder = new TextDecoder();
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    text += decoder.decode(value, { stream: true });
  }
}

export function browserRenderer(
  browser: ContentRenderer,
  budget: BrowserBudget,
  budgetMs: number = BROWSER_DAILY_BUDGET_MS,
  now: () => number = Date.now,
  callTimeoutMs: number = BROWSER_CALL_TIMEOUT_MS,
): RenderArticle {
  const limit = pLimit(BROWSER_CONCURRENCY);
  // quickAction() takes no signal, so a call that times out is abandoned, not cancelled,
  // and may hold a connection the rest of the run needs. After the first one, the tier is
  // off until the next run (a new renderer).
  let timedOut = false;
  return (url) =>
    limit(async () => {
      const today = new Date(now()).toISOString().slice(0, 10);
      if (budget.day !== today) {
        budget.day = today;
        budget.msUsed = 0;
      }
      if (timedOut || budget.msUsed >= budgetMs) return SKIPPED;

      // What the call cost, once a response says so (every response below 500 does).
      let used: number | undefined;
      try {
        const body = await withTimeout("browser render", callTimeoutMs, async (signal) => {
          const res = await browser.quickAction("content", {
            url,
            gotoOptions: { waitUntil: "networkidle2", timeout: BROWSER_TIMEOUT_MS },
            actionTimeout: BROWSER_ACTION_TIMEOUT_MS,
            // Text is all Readability needs; skipping the rest saves browser time.
            rejectResourceTypes: ["image", "media", "font", "stylesheet"],
          });
          const header = res.headers.get("x-browser-ms-used");
          const ms = header === null ? NaN : Number(header); // Number(null) would be 0
          if (Number.isFinite(ms) && ms >= 0) used = ms;
          if (!res.ok || !res.body || signal.aborted) {
            await res.body?.cancel();
            return null;
          }
          return JSON.parse(await readText(res.body, signal)) as {
            success?: boolean;
            result?: unknown;
          };
        });
        if (!body?.success || typeof body.result !== "string") return FAILED;
        return htmlToArticleText(body.result, url);
      } catch (e) {
        if (e instanceof TimeoutError) {
          timedOut = true;
          used ??= callTimeoutMs;
        }
        return FAILED;
      } finally {
        // Unknown usage: assume the page-load timeout, so a run of failures can't spend
        // past the budget unseen.
        budget.msUsed += used ?? BROWSER_TIMEOUT_MS;
      }
    });
}
