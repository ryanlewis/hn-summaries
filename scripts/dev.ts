// Offline preview (`bun run dev`): serves the real routes over the sample cache, plus the
// files in public/. No refresh, no network, no Cloudflare login.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { getStories, type CacheFile } from "../src/cache.js";
import { refreshState } from "../src/refresh.js";
import { route } from "../src/routes.js";

const PORT = Number(process.env.PORT ?? 8000);
const root = new URL("../", import.meta.url);
const cache = JSON.parse(
  readFileSync(new URL("fixtures/cache.sample.json", root), "utf8"),
) as CacheFile;
const TYPES: Record<string, string> = {
  ico: "image/x-icon",
  svg: "image/svg+xml",
  png: "image/png",
};

createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const type = TYPES[url.pathname.split(".").pop()!];
  if (type) {
    try {
      const body = readFileSync(new URL(`public${url.pathname}`, root));
      res.writeHead(200, { "content-type": type }).end(body);
      return;
    } catch {
      /* no such file: route() answers 404 */
    }
  }
  const out = route(url, {
    stories: getStories(cache),
    updatedAt: cache.updatedAt,
    state: refreshState,
    summaryModel: "sample-data",
  });
  res.writeHead(out.status, out.headers).end(out.body);
}).listen(PORT, () => console.log(`[dev] http://localhost:${PORT}`));
