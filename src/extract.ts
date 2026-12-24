// Article fetching + readable-text extraction. Runtime-neutral: the DOM used for
// Readability is supplied by the caller (`parse`): the Worker plugs in linkedom
// (dom-linkedom.ts), and the tests also run jsdom as a reference. All DOM values are
// cast to `any` so the project type-checks without pulling the "DOM" lib (which would
// collide with Node's global fetch/Response types).
import { Readability } from "@mozilla/readability";
import { decodeHtml } from "./charset.js";
import {
  ARTICLE_FETCH_TIMEOUT_MS,
  ARTICLE_MAX_BYTES,
  ARTICLE_TEXT_MAX_CHARS,
  BROWSER_RECOVERABLE_REASONS,
  USER_AGENT,
} from "./config.js";

export type ExtractFailReason =
  | "non-html"
  | "too-large"
  | "timeout"
  | "error"
  | "empty";

export type ExtractionResult =
  | { ok: true; text: string }
  // renderSkipped: the browser tier could have helped but wasn't tried (off, or over budget).
  | { ok: false; reason: ExtractFailReason; renderSkipped?: true };

/** Readability over a chunk of HTML; `url` is the document base URL. */
export type ParseArticle = (html: string, url: string) => ExtractionResult;
/** Render a page in a real browser and extract it (the fallback tier). */
export type RenderArticle = (url: string) => Promise<ExtractionResult>;

const BLOCKED_CONTENT_TYPES = [
  "application/pdf",
  "video/",
  "audio/",
  "image/",
  "application/octet-stream",
  "application/zip",
];

function isBlockedContentType(ct: string): boolean {
  const lc = ct.toLowerCase();
  return BLOCKED_CONTENT_TYPES.some((p) => lc.includes(p));
}

function isHtmlContentType(ct: string): boolean {
  const lc = ct.toLowerCase();
  return lc.includes("text/html") || lc.includes("application/xhtml");
}

export async function extractArticleText(
  url: string,
  parse: ParseArticle,
): Promise<ExtractionResult> {
  if (await headSaysBlocked(url)) return { ok: false, reason: "non-html" };

  let html: string;
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(ARTICLE_FETCH_TIMEOUT_MS),
      headers: {
        "user-agent": USER_AGENT,
        accept: "text/html,application/xhtml+xml",
      },
    });
    if (!res.ok) return { ok: false, reason: "error" };

    const ct = res.headers.get("content-type") ?? "";
    // If a content-type is present and it's clearly not HTML, bail to fallback.
    if (ct && !isHtmlContentType(ct)) return { ok: false, reason: "non-html" };
    if (!res.body) return { ok: false, reason: "error" };

    // Decode only once it is all here: the encoding may be declared in the page, and
    // neither that declaration nor a multibyte character may be cut at a chunk boundary.
    html = decodeHtml(await readCapped(res.body), ct);
  } catch (e) {
    // The timeout covers the body too, so it can surface from the request or the read.
    const timedOut = e instanceof Error && e.name === "TimeoutError";
    return { ok: false, reason: timedOut ? "timeout" : "error" };
  }

  if (!html.trim()) return { ok: false, reason: "empty" };

  return parse(html, url);
}

/** Best-effort HEAD pre-check (many servers don't support HEAD — ignore failures). */
async function headSaysBlocked(url: string): Promise<boolean> {
  try {
    const head = await fetch(url, {
      method: "HEAD",
      redirect: "follow",
      signal: AbortSignal.timeout(ARTICLE_FETCH_TIMEOUT_MS),
      headers: { "user-agent": USER_AGENT },
    });
    // No content-length / too-large rejection here. The GET streams with a hard byte cap
    // and extracts the (partial) HTML, so a large-but-readable article is still summarized
    // rather than forced to a discussion-only fallback — which the browser tier couldn't
    // recover either, since "too-large" isn't browser-recoverable.
    return head.ok && isBlockedContentType(head.headers.get("content-type") ?? "");
  } catch {
    return false;
  }
}

/** Read a body, stopping just past ARTICLE_MAX_BYTES so a giant page can't OOM us. */
async function readCapped(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total <= ARTICLE_MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    chunks.push(value);
  }
  // Over the cap: drop the rest. Readability copes with partial HTML.
  if (total > ARTICLE_MAX_BYTES) await reader.cancel().catch(() => {});

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Run Readability over an already-parsed document and return the readable text (or a
 * fail reason). The one extraction implementation behind every ParseArticle, whichever
 * DOM built `document`.
 */
export function readableText(document: unknown): ExtractionResult {
  try {
    const article = new Readability(document as any).parse() as
      | { textContent?: string }
      | null;
    const text = (article?.textContent ?? "").replace(/\s+\n/g, "\n").trim();
    if (!text) return { ok: false, reason: "empty" };
    return { ok: true, text: text.slice(0, ARTICLE_TEXT_MAX_CHARS) };
  } catch {
    return { ok: false, reason: "error" };
  }
}

/**
 * Tiered extraction: try the plain fetch+Readability path first; if it fails with a
 * reason a real browser can plausibly recover (see BROWSER_RECOVERABLE_REASONS), render
 * the page with `render` (Browser Rendering on the Worker).
 * Returns the fetch result unchanged when there is no `render` (tier disabled), the
 * reason isn't recoverable, or the render also fails.
 */
export async function extractArticleTextTiered(
  url: string,
  parse: ParseArticle,
  render?: RenderArticle,
): Promise<ExtractionResult> {
  const fetched = await extractArticleText(url, parse);
  if (fetched.ok) return fetched;

  if (
    !render ||
    !(BROWSER_RECOVERABLE_REASONS as readonly string[]).includes(fetched.reason)
  ) {
    return fetched;
  }

  const rendered = await render(url);
  if (rendered.ok) return rendered;

  // Both tiers failed — return the original fetch-path reason unchanged. It must stay one
  // of the ExtractFailReason literals: it's persisted as fallbackReason, tallied in
  // /status's byReason breakdown, and interpolated into the fallback summarization prompt.
  return rendered.renderSkipped ? { ...fetched, renderSkipped: true } : fetched;
}

/**
 * Pre-clean an HN comment / self-post body so block breaks survive textContent. HN
 * separates paragraphs with a bare `<p>`; a closed one yields two breaks, which tidyText
 * collapses. `<pre>` is left alone, so code keeps its lines and indentation.
 */
export function commentMarkupForText(html: string): string {
  return String(html)
    .replace(/<\/?p(?:\s[^>]*)?>\s*/gi, "\n\n")
    .replace(/<br\s*\/?>/gi, "\n");
}

/** Collapse the blank-line runs textContent leaves behind, keeping a first line's indent. */
export function tidyText(text: string): string {
  return text.replace(/\n{3,}/g, "\n\n").replace(/^\s*\n/, "").trimEnd();
}
