// Extraction over the committed fixtures: the Worker's linkedom DOM must give the same
// text as jsdom, and the fetch tier's guards must route to the right outcome.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as jsdom from "./dom-jsdom.js";
import * as linkedom from "../src/dom-linkedom.js";
import { extractArticleTextTiered, type ExtractionResult } from "../src/extract.js";
import { runRefresh } from "../src/refresh.js";

const fixture = (name: string) =>
  readFileSync(new URL(`../fixtures/articles/${name}`, import.meta.url), "utf8");
const URL_ = "https://example.com/post";

describe("Readability over fixtures", () => {
  test("blog post: article text only, identical across DOMs", () => {
    const html = fixture("blog-post.html");
    const a = jsdom.htmlToArticleText(html, URL_);
    const b = linkedom.htmlToArticleText(html, URL_);
    expect(a.ok).toBe(true);
    expect(b).toEqual(a);
    const text = (b as { text: string }).text;
    expect(text).toContain("The cache is bounded twice.");
    expect(text).toContain("Bound everything, and make the bounds visible.");
    expect(text).not.toContain("Popular posts");
    expect(text).not.toContain("All rights reserved");
  });

  test("JS shell: empty on both DOMs", () => {
    const html = fixture("js-shell.html");
    expect(jsdom.htmlToArticleText(html, URL_)).toEqual({ ok: false, reason: "empty" });
    expect(linkedom.htmlToArticleText(html, URL_)).toEqual({ ok: false, reason: "empty" });
  });

  test("blank HTML is empty", () => {
    expect(linkedom.htmlToArticleText("  \n", URL_)).toEqual({ ok: false, reason: "empty" });
  });
});

describe("pages without a full <html>/<head>/<body>: same text as jsdom", () => {
  const sentence = "A paragraph of prose, long enough for Readability to score it as content. ";
  const P = `<p>${sentence.repeat(5)}</p>`;
  const PP = P + P;
  const title = "<title>A page title</title>";
  const h1 = "<h1>A page title</h1>";
  const readable: Record<string, string> = {
    "doctype, no wrapper tags": `<!DOCTYPE html>${title}<meta charset=utf-8><article>${PP}</article>`,
    "no doctype, no wrapper tags": `${title}<meta charset=utf-8><article>${PP}</article>`,
    "head and body, no html": `<head>${title}</head><body>${PP}</body>`,
    "html, no body": `<!DOCTYPE html><html>${title}${PP}</html>`,
    "html and head, no body": `<!DOCTYPE html><html><head>${title}</head>${PP}</html>`,
    "plain text": sentence.repeat(10),
    "body content inside head": `<html><head>${title}${PP}</head><body>${P}</body></html>`,
    "content after an early </body>": `<html><head>${title}</head><body>${P}</body>${PP}</html>`,
    "content after an early </html>": `<html><head>${title}</head><body>${P}</body></html>${PP}`,
    "wrapper tags only in a comment, script and attribute":
      `<!-- <body> -->${title}<script>var s = "<html><body>";</script><article title="<body>">${PP}</article>`,
    "title after body content": `<p>Stray words</p>${title}<article>${h1}${PP}</article>`,
  };
  for (const [name, html] of Object.entries(readable)) {
    test(name, () => {
      const expected = jsdom.htmlToArticleText(html, URL_);
      expect(expected.ok).toBe(true);
      expect(linkedom.htmlToArticleText(html, URL_)).toEqual(expected);
    });
  }

  test("a page cut off inside its head is still empty", () => {
    for (const cut of ["<scr", "<script>var a = 1;</script><scr", "<title>A page</title><sty"]) {
      const html = `<!DOCTYPE html><html><head><meta charset=utf-8>${cut}`;
      expect(jsdom.htmlToArticleText(html, URL_)).toEqual({ ok: false, reason: "empty" });
      expect(linkedom.htmlToArticleText(html, URL_)).toEqual({ ok: false, reason: "empty" });
    }
  });
});

describe("htmlToText (HN comment bodies)", () => {
  const samples = [
    "Plain text with &amp; entities &lt;b&gt; &#x27;quoted&#x27;",
    "First paragraph.<p>Second paragraph with <a href=\"https://x.test\" rel=\"nofollow\">a link</a>.<p>Third.",
    "<pre><code>  indented code\n  more</code></pre><p>after code",
    "line one<br>line two<br/>line three",
    "<i>emphasis</i> and a stray &gt; sign",
  ];
  for (const s of samples) {
    test(`same text across DOMs: ${s.slice(0, 30)}`, () => {
      expect(linkedom.htmlToText(s)).toBe(jsdom.htmlToText(s));
    });
  }

  const texts: Record<string, [html: string, text: string]> = {
    "a bare <p> separates paragraphs": ["a<p>b<p>c", "a\n\nb\n\nc"],
    "closed paragraphs get one blank line": ["<p>a</p><p class=x>b</p>\n<p>c</p>", "a\n\nb\n\nc"],
    "a code block keeps its lines and indentation": [
      "Try:<p><pre><code>    def f():\n        return 1\n</code></pre>\nIt works.<p>Bye",
      "Try:\n\n    def f():\n        return 1\n\nIt works.\n\nBye",
    ],
    "so does one that opens the comment": [
      "<p><pre><code>  if x:\n    y\n</code></pre>",
      "  if x:\n    y",
    ],
  };
  for (const [name, [html, text]] of Object.entries(texts)) {
    test(name, () => {
      expect(linkedom.htmlToText(html)).toBe(text);
      expect(jsdom.htmlToText(html)).toBe(text);
    });
  }

  test("in the prompt, only a new comment starts at the margin", async () => {
    const items: Record<string, object> = {
      1: { id: 1, type: "story", title: "T", text: "body", score: 10_000, kids: [2, 3] },
      2: { id: 2, type: "comment", text: "Two points:<p>- one<p>- two" },
      3: { id: 3, type: "comment", text: "Agreed." },
    };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: unknown) => {
      const id = String(url).match(/item\/(\d+)\.json/)?.[1];
      return Response.json(id ? items[id] : [1]);
    }) as typeof fetch;
    let comments = "";
    try {
      await runRefresh({
        loadCache: async () => ({ version: 1, updatedAt: 0, stories: {} }),
        saveCache: async () => {},
        extractArticle: async () => ({ ok: false, reason: "empty" }),
        htmlToText: linkedom.htmlToText,
        summarize: async (i) => ((comments = i.commentsText), "summary"),
      });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(comments).toBe("- Two points:\n\n  - one\n\n  - two\n- Agreed.");
  });
});

describe("tiered extraction (fetch guards)", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function serve(body: string | Uint8Array | ReadableStream, init: ResponseInit) {
    globalThis.fetch = (async (_url: unknown, opts?: RequestInit) => {
      if (opts?.method === "HEAD") return new Response(null, init);
      return new Response(body, init);
    }) as typeof fetch;
  }

  let renders: string[];
  const render = async (url: string): Promise<ExtractionResult> => {
    renders.push(url);
    return linkedom.htmlToArticleText(fixture("blog-post.html"), url);
  };

  test("readable HTML is extracted without the browser tier", async () => {
    renders = [];
    serve(fixture("blog-post.html"), { headers: { "content-type": "text/html; charset=utf-8" } });
    const r = await extractArticleTextTiered(URL_, linkedom.htmlToArticleText, render);
    expect(r.ok).toBe(true);
    expect(renders).toEqual([]);
  });

  test("a JS shell falls through to the browser tier", async () => {
    renders = [];
    serve(fixture("js-shell.html"), { headers: { "content-type": "text/html" } });
    const r = await extractArticleTextTiered(URL_, linkedom.htmlToArticleText, render);
    expect(renders).toEqual([URL_]);
    expect(r.ok).toBe(true);
  });

  test("an HTTP error tries the browser tier, and keeps the fetch reason if it fails too", async () => {
    renders = [];
    serve("nope", { status: 503, headers: { "content-type": "text/html" } });
    const failing = async (url: string): Promise<ExtractionResult> => {
      renders.push(url);
      return { ok: false, reason: "empty" };
    };
    const r = await extractArticleTextTiered(URL_, linkedom.htmlToArticleText, failing);
    expect(renders).toEqual([URL_]);
    expect(r).toEqual({ ok: false, reason: "error" });
  });

  test("a PDF is non-html and never rendered", async () => {
    renders = [];
    serve(new Uint8Array([37, 80, 68, 70]), { headers: { "content-type": "application/pdf" } });
    const r = await extractArticleTextTiered(URL_, linkedom.htmlToArticleText, render);
    expect(r).toEqual({ ok: false, reason: "non-html" });
    expect(renders).toEqual([]);
  });

  test("no browser tier: the fetch reason is returned", async () => {
    serve(fixture("js-shell.html"), { headers: { "content-type": "text/html" } });
    const r = await extractArticleTextTiered(URL_, linkedom.htmlToArticleText);
    expect(r).toEqual({ ok: false, reason: "empty" });
  });

  describe("page charset", () => {
    // Latin-1 string to bytes, so each test spells out the bytes on the wire.
    const bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
    const decoded = async (body: Uint8Array | ReadableStream, contentType = "text/html") => {
      serve(body, { headers: { "content-type": contentType } });
      const r = await extractArticleTextTiered(URL_, (html) => ({ ok: true, text: html }));
      return r.ok ? r.text : r.reason;
    };
    const chunked = (body: Uint8Array, size: number) =>
      new ReadableStream({
        start(c) {
          for (let i = 0; i < body.length; i += size) c.enqueue(body.slice(i, i + size));
          c.close();
        },
      });

    test("the content-type charset, however it is quoted or cased", async () => {
      for (const ct of [
        "text/html; charset=iso-8859-1",
        'text/html; charset="iso-8859-1"',
        "Text/HTML;CHARSET=ISO-8859-1",
        "text/html; charset = 'Latin1' ; x=y",
      ]) {
        expect(await decoded(bytes("caf\xe9"), ct)).toBe("caf\u00e9");
      }
    });

    test("legacy multi-byte and Cyrillic encodings", async () => {
      expect(await decoded(bytes("\x93\xfa\x96\x7b"), "text/html; charset=Shift_JIS")).toBe("日本");
      expect(await decoded(bytes("\xc4\xe3\xba\xc3"), "text/html; charset=gb2312")).toBe("你好");
      expect(await decoded(bytes("\xc7\xd1\xb1\xdb"), "text/html; charset=euc-kr")).toBe("한글");
      expect(await decoded(bytes("\xcc\xe8\xf0"), "text/html; charset=windows-1251")).toBe("Мир");
    });

    test("a <meta> declaration, when the header has no usable charset", async () => {
      for (const meta of [
        "<meta charset=windows-1251>",
        "<META name=x CharSet='Windows-1251' />",
        '<meta http-equiv="Content-Type" content="text/html; charset=windows-1251">',
        "<meta content='text/html;charset=windows-1251' http-equiv=content-type>",
        "<meta charset=bogus><meta charset=windows-1251>",
        '<!-- <meta charset=koi8-r> --><a title="<meta charset=koi8-r>"><meta charset=windows-1251>',
        '<meta name=x content="stray""><meta charset="windows-1251">',
        "<meta name=description content='charset=koi8-r'><meta charset=windows-1251>",
      ]) {
        const page = bytes(`<html><head>${meta}</head>\xcc\xe8\xf0`);
        expect(await decoded(page)).toEndWith("Мир");
        expect(await decoded(page, "text/html; charset=nonsense")).toEndWith("Мир");
      }
    });

    test("a declaration and characters split across chunks", async () => {
      const page = bytes("<head><meta charset=shift_jis></head>\x93\xfa\x96\x7b");
      for (const size of [1, 7, 38]) {
        expect(await decoded(chunked(page, size))).toEndWith("</head>日本");
      }
    });

    test("BOM beats header, header beats meta", async () => {
      const meta = "<meta charset=windows-1251>";
      const latin1 = "text/html; charset=iso-8859-1";
      expect(await decoded(bytes(`\xef\xbb\xbf${meta}\xc3\xa9`), latin1)).toBe(`${meta}\u00e9`);
      expect(await decoded(bytes("\xff\xfeh\0i\0"), latin1)).toBe("hi");
      expect(await decoded(bytes("\xfe\xff\0h\0i"), latin1)).toBe("hi");
      expect(await decoded(bytes(`${meta}\xe9`), latin1)).toBe(`${meta}\u00e9`);
    });

    test("otherwise UTF-8, as before", async () => {
      const e = "\xc3\xa9";
      const pages: [string, string?][] = [
        [e],
        [e, "text/html; charset=utf-8"],
        [e, "text/html; charset=nonsense"],
        [e, "text/html; charset="],
        [`<meta charset=utf-16>${e}`], // readable as ASCII, so it can't be UTF-16
        [`<meta charset=nonsense>${e}`],
        [`${" ".repeat(1024)}<meta charset=windows-1251>${e}`], // past the first 1024 bytes
      ];
      for (const [page, ct] of pages) {
        expect(await decoded(bytes(page), ct)).toEndWith("\u00e9");
      }
      expect(await decoded(chunked(bytes(e + e), 1))).toBe("\u00e9\u00e9");
      expect(await decoded(bytes("ok \xe9"))).toBe("ok \ufffd");
      expect(await decoded(bytes("ok \xc3"))).toBe("ok \ufffd");
    });
  });
});
