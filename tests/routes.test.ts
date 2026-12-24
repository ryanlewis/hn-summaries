// Feed compatibility: GUIDs, query params and warm-up, rendered through the routes
// both runtimes share, over the committed sample cache.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { type CachedStory, getStories, type CacheFile } from "../src/cache.js";
import { refreshState } from "../src/refresh.js";
import { route } from "../src/routes.js";

const cache = JSON.parse(
  readFileSync(new URL("../fixtures/cache.sample.json", import.meta.url), "utf8"),
) as CacheFile;
const stories = getStories(cache);
const ctx = { stories, updatedAt: cache.updatedAt, state: refreshState, summaryModel: "test-model" };
const get = (path: string, c = ctx) => route(new URL(`https://hn.rlew.io${path}`), c);
const guids = (xml: string) =>
  [...xml.matchAll(/<guid isPermaLink="false">([^<]+)<\/guid>/g)].map((m) => m[1]);

describe("/feed", () => {
  test("every GUID is the HN item URL, one per story", () => {
    const res = get("/feed?count=200");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/rss+xml; charset=utf-8");
    const ids = guids(res.body);
    expect(ids.length).toBe(stories.length);
    expect(new Set(ids)).toEqual(
      new Set(stories.map((s) => `https://news.ycombinator.com/item?id=${s.id}`)),
    );
  });

  test("the same story has the same GUID in both sorts", () => {
    const date = new Set(guids(get("/feed?count=200").body));
    for (const g of guids(get("/feed?sort=points&count=200").body)) {
      expect(date.has(g)).toBe(true);
    }
  });

  test("points sort is on-list only, in rank order", () => {
    const onList = stories.filter((s) => s.onList !== false).sort((a, b) => a.rank - b.rank);
    expect(guids(get("/feed?sort=points&count=200").body)).toEqual(
      onList.map((s) => `https://news.ycombinator.com/item?id=${s.id}`),
    );
  });

  test("count and min_points filter", () => {
    expect(guids(get("/feed?count=3").body).length).toBe(3);
    const min = 500;
    expect(guids(get(`/feed?count=200&min_points=${min}`).body).length).toBe(
      stories.filter((s) => s.score >= min).length,
    );
  });

  test("/feed.xml is the same feed", () => {
    expect(get("/feed.xml").body).toBe(get("/feed").body);
  });

  test("503 while the cache is empty", () => {
    const res = get("/feed", { ...ctx, stories: [] });
    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBe("60");
  });
});

describe("/feed with awkward story text", () => {
  // Render one story with these fields and parse the feed strictly: JSDOM throws on XML
  // that isn't well-formed.
  const item = (fields: Partial<CachedStory>) => {
    const story: CachedStory = { ...stories[0]!, ...fields };
    const res = get("/feed", { ...ctx, stories: [story] });
    expect(res.status).toBe(200);
    const doc = new JSDOM(res.body, { contentType: "application/xml" }).window.document;
    const text = (tag: string) => doc.querySelector(`item > ${tag}`)?.textContent ?? "";
    return { title: text("title"), link: text("link"), description: text("description") };
  };

  test("characters XML forbids are dropped from the title", () => {
    expect(item({ title: "Back\u0008space \uFFFE\uFFFFtitle" }).title).toBe("Backspace title");
  });

  test("characters XML forbids are dropped from the summary and author", () => {
    const { description } = item({ summary: "One\u0000 two\u0001 three", by: "al\u001Fice" });
    expect(description).toContain("<p>One two three</p>");
    expect(description).toContain("by alice");
  });

  test("tabs, newlines and astral characters are kept", () => {
    expect(item({ title: "a\tb\nc \u{1F600}" }).title).toBe("a\tb\nc \u{1F600}");
  });

  test("a title can hold ]]> any number of times", () => {
    for (const title of ["a ]]> b", "a ]]> b ]]> c", "]]>]]>]]>"]) {
      expect(item({ title }).title).toBe(title);
    }
  });

  test("a ]]> left by dropping a character is still escaped", () => {
    expect(item({ title: "a ]]\u0008> b ]]\u0000> c" }).title).toBe("a ]]> b ]]> c");
  });

  test("an unparseable article URL links to the HN comments instead", () => {
    const hnUrl = `https://news.ycombinator.com/item?id=${stories[0]!.id}`;
    for (const url of ["not a url", "http://", ""]) {
      const { link, description } = item({ url });
      expect(link).toBe(hnUrl);
      expect(description).toContain(`<a href="${hnUrl}">Original article</a>`);
    }
  });
});

describe("other routes", () => {
  test("/status omits process-only fields when not given", () => {
    const body = JSON.parse(get("/status").body);
    expect(body.cache.total).toBe(stories.length);
    expect("uptimeSeconds" in body).toBe(false);
    expect("refreshRunning" in body).toBe(false);
  });

  test("landing page names the model and carries the head HTML", () => {
    const res = get("/", { ...ctx, extraHeadHtml: "<meta name=x-test>" } as typeof ctx);
    expect(res.body).toContain("summaries by test-model");
    expect(res.body).toContain("<meta name=x-test>");
  });

  test("robots and 404", () => {
    expect(get("/robots.txt").body).toBe("User-agent: *\nAllow: /\n");
    expect(get("/nope").status).toBe(404);
  });
});
