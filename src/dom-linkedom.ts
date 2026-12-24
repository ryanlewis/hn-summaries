// linkedom-backed DOM helpers for the Worker, the Workers-compatible counterpart of
// dom-jsdom.ts (jsdom needs Node internals workerd doesn't have). Readability gives the
// same text over either DOM: identical output on 23 of 23 real best-list articles when
// this was written (docs/workers-migration.md), at a fraction of the CPU.
import { parseHTML } from "linkedom";
import {
  commentMarkupForText,
  readableText,
  tidyText,
  type ExtractionResult,
} from "./extract.js";

// Elements an HTML parser keeps in <head> when they come before any body content.
const HEAD_ELEMENTS = new Set([
  "base", "basefont", "bgsound", "link", "meta", "noframes", "noscript", "script",
  "style", "template", "title",
]);
const WRAPPERS = new Set(["html", "head", "body"]);

const isElement = (node: any): boolean => node.nodeType === 1;
const isBlank = (node: any): boolean =>
  node.nodeType === 8 || (node.nodeType === 3 && !node.textContent.trim());
const isHeadContent = (node: any): boolean =>
  isElement(node) ? HEAD_ELEMENTS.has(node.localName) : isBlank(node);

/** True when the tree is already <html> holding an optional <head>, then one <body>. */
function hasSkeleton(document: any): boolean {
  const html = document.documentElement;
  if (html?.localName !== "html") return false;
  const outside = [...document.childNodes, ...html.childNodes].filter(
    (node) => node !== html && node.nodeType !== 10 && !isBlank(node),
  );
  const body = outside.pop();
  const head = outside.pop();
  return (
    body?.localName === "body" &&
    outside.length === 0 &&
    (!head || (head.localName === "head" && [...head.childNodes].every(isHeadContent)))
  );
}

/**
 * Give the document the <html>, <head> and <body> an HTML parser would. Those tags are
 * optional in HTML, but linkedom only builds the elements it sees tags for, and its
 * `document.body` is then a new, empty element: Readability would find no article.
 */
function normalizeSkeleton(document: any): void {
  if (hasSkeleton(document)) return;
  const html = document.createElement("html");
  const head = document.createElement("head");
  const body = document.createElement("body");
  const targets: Record<string, any> = { html, head, body };
  let inBody = false;
  const place = (parent: any): void => {
    for (const node of [...parent.childNodes]) {
      if (node.nodeType === 10) continue; // doctype
      if (isElement(node) && WRAPPERS.has(node.localName)) {
        for (const { name, value } of [...node.attributes]) {
          const target = targets[node.localName];
          if (!target.hasAttribute(name)) target.setAttribute(name, value);
        }
        if (node.localName === "body") inBody = true;
        place(node);
        node.remove();
      } else {
        inBody ||= !isHeadContent(node);
        (inBody ? body : head).appendChild(node);
      }
    }
  };
  place(document);
  html.append(head, body);
  document.appendChild(html);
  // linkedom looks for the title in <head> only; a parser's document.title is the first
  // one anywhere, and Readability uses it to tell the article's heading from the rest.
  const strayTitle = [...body.getElementsByTagName("title")].find((t) => !t.closest("svg"));
  if (strayTitle && !document.title) document.title = strayTitle.textContent;
}

/**
 * Drop a tag cut off by the end of the input, as an HTML parser does. linkedom turns
 * some of them (`<scr`) into text, which would make a page cut inside its head readable.
 */
function dropUnfinishedTag(html: string): string {
  const start = html.lastIndexOf("<");
  const unfinished =
    start > html.lastIndexOf(">") && /^<\/?[a-z]/i.test(html.slice(start, start + 3));
  return unfinished ? html.slice(0, start) : html;
}

export function htmlToArticleText(html: string, _url: string): ExtractionResult {
  if (!html.trim()) return { ok: false, reason: "empty" };
  try {
    const { document } = parseHTML(dropUnfinishedTag(html));
    normalizeSkeleton(document);
    return readableText(document);
  } catch {
    return { ok: false, reason: "error" };
  }
}

export function htmlToText(html: string): string {
  const { document } = parseHTML("<!DOCTYPE html><html><body></body></html>");
  const el: any = document.body;
  el.innerHTML = commentMarkupForText(html);
  return tidyText(el.textContent ?? "");
}
