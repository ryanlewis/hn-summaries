// The HN client: what counts as a usable story or comment, and which failures throw.
import { afterEach, describe, expect, test } from "bun:test";
import { fetchBestIds, fetchComment, fetchStory } from "../src/hn.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

let calls: { url: string; signal: unknown }[] = [];
function serve(respond: () => Response) {
  calls = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), signal: init?.signal });
    return respond();
  }) as typeof fetch;
}
const json = (body: unknown) => serve(() => Response.json(body));

const failures: [string, () => Response][] = [
  // The body is a usable item, so only the status can be what rejects it.
  ["HTTP error", () => Response.json({ id: 7, title: "T", text: "t" }, { status: 503 })],
  ["malformed JSON", () => new Response("{not json")],
  ["network error", () => { throw new Error("offline"); }],
];

describe("fetchBestIds", () => {
  test("returns the ids in list order, under a timeout", async () => {
    json([3, 1, 2]);
    expect(await fetchBestIds()).toEqual([3, 1, 2]);
    expect(calls[0]!.url).toBe("https://hacker-news.firebaseio.com/v0/beststories.json");
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  test.each([null, { error: "x" }, "12"])("a non-array body (%p) is an empty list", async (body) => {
    json(body);
    expect(await fetchBestIds()).toEqual([]);
  });

  // Unlike the item fetches: the cycle must fail rather than see an empty list.
  test.each(failures)("%s throws", async (_name, respond) => {
    serve(respond);
    await expect(fetchBestIds()).rejects.toThrow();
  });
});

describe("fetchStory", () => {
  const story = { id: 7, type: "story", title: "T", score: 1 };

  test("returns the item, under a timeout", async () => {
    json(story);
    expect(await fetchStory(7)).toEqual(story);
    expect(calls[0]!.url).toBe("https://hacker-news.firebaseio.com/v0/item/7.json");
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  test("an item without a type is accepted as a story", async () => {
    json({ id: 7, title: "T" });
    expect(await fetchStory(7)).toEqual({ id: 7, title: "T" });
  });

  test.each([
    ["missing", null],
    ["dead", { ...story, dead: true }],
    ["deleted", { ...story, deleted: true }],
    ["another type", { ...story, type: "job" }],
    ["untitled", { ...story, title: undefined }],
    ["empty title", { ...story, title: "" }],
  ])("%s is null", async (_name, body) => {
    json(body);
    expect(await fetchStory(7)).toBeNull();
  });

  test.each(failures)("%s is null", async (_name, respond) => {
    serve(respond);
    expect(await fetchStory(7)).toBeNull();
  });
});

describe("fetchComment", () => {
  const comment = { id: 7, type: "comment", text: "hi" };

  test("returns the item, under a timeout", async () => {
    json(comment);
    expect(await fetchComment(7)).toEqual(comment);
    expect(calls[0]!.url).toBe("https://hacker-news.firebaseio.com/v0/item/7.json");
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  test.each([
    ["missing", null],
    ["dead", { ...comment, dead: true }],
    ["deleted", { ...comment, deleted: true }],
    ["no text", { ...comment, text: undefined }],
    ["empty text", { ...comment, text: "" }],
  ])("%s is null", async (_name, body) => {
    json(body);
    expect(await fetchComment(7)).toBeNull();
  });

  test.each(failures)("%s is null", async (_name, respond) => {
    serve(respond);
    expect(await fetchComment(7)).toBeNull();
  });
});
