// The cache's two bounds: age off the list (pruneStale) and total size (capCache).
import { describe, expect, test } from "bun:test";
import { capCache, pruneStale, type CachedStory, type CacheFile } from "../src/cache.js";
import { OFFLIST_RETENTION_MS } from "../src/config.js";

const NOW = Date.parse("2026-06-01T12:00:00Z");

function cacheOf(...stories: (Partial<CachedStory> & { id: number })[]): CacheFile {
  return {
    version: 1,
    updatedAt: 0,
    stories: Object.fromEntries(
      stories.map((s) => [
        String(s.id),
        {
          title: "T", score: 1, by: "a", time: 1, descendants: 0, summary: "s",
          isFallback: false, generatedAt: NOW, rank: 0, ...s,
        },
      ]),
    ),
  };
}
const ids = (cache: CacheFile) => Object.keys(cache.stories).map(Number);

describe("pruneStale", () => {
  test("drops off-list stories only once they are past the retention window", () => {
    const cache = cacheOf(
      { id: 1, onList: false, lastSeenAt: NOW - OFFLIST_RETENTION_MS },
      { id: 2, onList: false, lastSeenAt: NOW - OFFLIST_RETENTION_MS - 1 },
      { id: 3, onList: false, lastSeenAt: 1 },
    );
    expect(pruneStale(cache, NOW)).toBe(2);
    expect(ids(cache)).toEqual([1]);
  });

  test("keeps on-list and legacy (no onList) stories however old", () => {
    const cache = cacheOf({ id: 1, onList: true, lastSeenAt: 1 }, { id: 2, lastSeenAt: 1 }, { id: 3 });
    expect(pruneStale(cache, NOW)).toBe(0);
    expect(ids(cache)).toEqual([1, 2, 3]);
  });

  test("an off-list story without lastSeenAt counts as never seen", () => {
    const cache = cacheOf({ id: 1, onList: false });
    expect(pruneStale(cache, NOW)).toBe(1);
    expect(ids(cache)).toEqual([]);
  });
});

describe("capCache", () => {
  test("does nothing at the cap", () => {
    const cache = cacheOf({ id: 1, onList: false }, { id: 2, onList: false });
    expect(capCache(cache, 2)).toBe(0);
    expect(ids(cache)).toEqual([1, 2]);
  });

  test("evicts the oldest summaries first, down to the cap", () => {
    const cache = cacheOf(
      { id: 1, onList: false, generatedAt: NOW - 1 },
      { id: 2, onList: false, generatedAt: NOW - 3 },
      { id: 3, onList: false, generatedAt: NOW },
      { id: 4, onList: false, generatedAt: NOW - 2 },
    );
    expect(capCache(cache, 2)).toBe(2);
    expect(ids(cache)).toEqual([1, 3]);
  });

  test("a story without generatedAt is aged by its post time, in seconds", () => {
    const cache = cacheOf(
      { id: 1, onList: false, generatedAt: 0, time: NOW / 1000 },
      { id: 2, onList: false, generatedAt: NOW - 1 },
    );
    expect(capCache(cache, 1)).toBe(1);
    expect(ids(cache)).toEqual([1]);
  });

  test("never evicts on-list or legacy stories, even when still over the cap", () => {
    const cache = cacheOf(
      { id: 1, onList: true, generatedAt: 1 },
      { id: 2, generatedAt: 1 },
      { id: 3, onList: false },
    );
    expect(capCache(cache, 1)).toBe(1);
    expect(ids(cache)).toEqual([1, 2]);
  });
});
