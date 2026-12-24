// jsdom versions of the Worker's DOM helpers (src/dom-linkedom.ts): the reference the
// extraction tests compare linkedom against.
import { JSDOM, VirtualConsole } from "jsdom";
import {
  commentMarkupForText,
  readableText,
  tidyText,
  type ExtractionResult,
} from "../src/extract.js";

/**
 * Run Readability over a chunk of HTML and return the readable text (or a fail
 * reason). `url` is the document base URL.
 */
export function htmlToArticleText(html: string, url: string): ExtractionResult {
  if (!html.trim()) return { ok: false, reason: "empty" };
  try {
    const dom = new JSDOM(html, {
      url,
      virtualConsole: new VirtualConsole(), // silent: no listeners attached
    });
    return readableText(dom.window.document);
  } catch {
    return { ok: false, reason: "error" };
  }
}

// --- HTML → plain text (HN comment & self-post bodies) ---
// One reusable scratch document. htmlToText runs fully synchronously (no await),
// so even under concurrent refresh workers there's no interleaving on it.
const scratchDoc: any = new JSDOM(
  "<!DOCTYPE html><body><div id='scratch'></div></body>",
  { virtualConsole: new VirtualConsole() },
).window.document;

export function htmlToText(html: string): string {
  const el = scratchDoc.getElementById("scratch");
  el.innerHTML = commentMarkupForText(html);
  const text: string = el.textContent ?? "";
  el.innerHTML = "";
  return tidyText(text);
}
