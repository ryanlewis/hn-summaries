// The Worker's KV layout. A separate module because a Worker's entry may export only
// handlers.
import type { CacheFile } from "../cache.js";
import { CACHE_VERSION } from "../config.js";
import type { RefreshState } from "../refresh.js";
import type { BrowserBudget } from "./browser.js";

// KV keys. "cache" holds every cached story in one document; "status" holds the last
// cycle's telemetry for /status.
export const CACHE_KEY = "cache";
export const STATUS_KEY = "status";

export interface StoredStatus {
  state: RefreshState;
  browser: BrowserBudget;
}

export async function loadCacheFile(kv: KVNamespace): Promise<CacheFile> {
  const c = await kv.get<CacheFile>(CACHE_KEY, "json");
  // A version mismatch reads as empty: bump CACHE_VERSION to drop the stored cache.
  if (c && c.version === CACHE_VERSION && c.stories) return c;
  return { version: CACHE_VERSION, updatedAt: 0, stories: {} };
}

export async function loadStatus(kv: KVNamespace): Promise<StoredStatus | null> {
  return kv.get<StoredStatus>(STATUS_KEY, "json");
}

