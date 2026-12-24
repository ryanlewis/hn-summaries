// Stubs for driving the Worker's entry point without Cloudflare or the network: KV, AI,
// BROWSER, and a fetch() that knows HN and two article hosts and rejects anything else.
import { MIN_POINTS_TO_SUMMARIZE } from "../src/config.js";

const paragraphs = (text: string) =>
  `<html><body><article><p>${`${text} `.repeat(40)}</p></article></body></html>`;

/** KV that stores strings, as the real one does, so nothing is shared by reference. */
export function stubKV(initial: Record<string, unknown> = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  const reads: string[] = [];
  const writes: string[] = [];
  return {
    reads,
    writes,
    /** The parsed value of a key, or null. */
    peek: (key: string) => JSON.parse(data.get(key) ?? "null"),
    async get(key: string, type: string) {
      reads.push(key);
      if (type !== "json") throw new Error(`unexpected KV read type: ${type}`);
      return JSON.parse(data.get(key) ?? "null");
    },
    async put(key: string, value: string) {
      writes.push(key);
      data.set(key, value);
    },
  };
}

export function stubEnv(kv: ReturnType<typeof stubKV>) {
  const prompts: string[] = [];
  const rendered: string[] = [];
  const env = {
    CACHE: kv,
    AI: {
      run: async (_model: string, inputs: any) => (
        prompts.push(inputs.messages[1].content), { response: "A summary." }
      ),
    },
    BROWSER: {
      quickAction: async (_action: string, options: { url: string }) => (
        rendered.push(options.url),
        Response.json(
          { success: true, result: paragraphs("Rendered text.") },
          { headers: { "x-browser-ms-used": "900" } },
        )
      ),
    },
  };
  return { env: env as any, prompts, rendered };
}

const score = MIN_POINTS_TO_SUMMARIZE;
const items: Record<string, object> = {
  1: { id: 1, type: "story", title: "One", url: "https://blocked.test/1", score, by: "a", time: 1, kids: [11] },
  2: { id: 2, type: "story", title: "Two", url: "https://plain.test/2", score, by: "b", time: 2 },
  11: { id: 11, type: "comment", text: "nice &amp; tidy" },
};

/** `best` answers the best-list request. blocked.test needs a browser; plain.test doesn't. */
export function stubFetch(best: () => Response = () => Response.json([1, 2])) {
  globalThis.fetch = (async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/beststories.json")) return best();
    const id = url.pathname.match(/\/item\/(\d+)\.json$/)?.[1];
    if (id) return Response.json(items[id] ?? null);
    if (url.host === "blocked.test") return new Response("no", { status: 503 });
    if (url.host === "plain.test") {
      return new Response(paragraphs("Plain text."), { headers: { "content-type": "text/html" } });
    }
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;
}
