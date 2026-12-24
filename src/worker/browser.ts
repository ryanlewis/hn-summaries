// The Worker's browser tier: Cloudflare Browser Rendering's /content Quick Action
// renders the page, and the rendered HTML goes through the same Readability path as the
// fetch tier. Reached only for fetch failures a renderer can plausibly recover (see
// extractArticleTextTiered), under its own concurrency cap and a daily time budget that
// keeps usage inside the plan's included browser hours.
import pLimit from "p-limit";
import {
  BROWSER_CALL_TIMEOUT_MS,
  BROWSER_CONCURRENCY,
  BROWSER_DAILY_BUDGET_MS,
  BROWSER_TIMEOUT_MS,
} from "../config.js";
import { htmlToArticleText } from "../dom-linkedom.js";
import type { ExtractionResult, RenderArticle } from "../extract.js";
import { withTimeout } from "./timeout.js";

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

export function browserRenderer(
  browser: ContentRenderer,
  budget: BrowserBudget,
  budgetMs: number = BROWSER_DAILY_BUDGET_MS,
  now: () => number = Date.now,
  callTimeoutMs: number = BROWSER_CALL_TIMEOUT_MS,
): RenderArticle {
  const limit = pLimit(BROWSER_CONCURRENCY);
  return (url) =>
    limit(async () => {
      const today = new Date(now()).toISOString().slice(0, 10);
      if (budget.day !== today) {
        budget.day = today;
        budget.msUsed = 0;
      }
      if (budget.msUsed >= budgetMs) return FAILED;

      // What the call cost, once a response says so. Until then, or without the header (set
      // on every response below 500), assume the page-load timeout, so a run of failures
      // can't spend past the budget unseen.
      let used = BROWSER_TIMEOUT_MS;
      try {
        // quickAction() takes no signal, so a timeout only stops the waiting.
        const body = await withTimeout("browser render", callTimeoutMs, async () => {
          const res = await browser.quickAction("content", {
            url,
            gotoOptions: { waitUntil: "networkidle2", timeout: BROWSER_TIMEOUT_MS },
            // Text is all Readability needs; skipping the rest saves browser time.
            rejectResourceTypes: ["image", "media", "font", "stylesheet"],
          });
          const header = res.headers.get("x-browser-ms-used");
          const ms = header === null ? NaN : Number(header); // Number(null) would be 0
          if (Number.isFinite(ms) && ms >= 0) used = ms;
          if (!res.ok) {
            await res.body?.cancel();
            return null;
          }
          return (await res.json()) as { success?: boolean; result?: unknown };
        });
        if (!body?.success || typeof body.result !== "string") return FAILED;
        return htmlToArticleText(body.result, url);
      } catch {
        return FAILED;
      } finally {
        budget.msUsed += used;
      }
    });
}
