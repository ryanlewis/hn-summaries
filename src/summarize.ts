// Summarization prompts and retry. The model call itself is in src/worker/summarize.ts.
import { RETRY_ATTEMPTS, RETRY_BASE_DELAY_MS } from "./config.js";

export const SYSTEM_PROMPT =
  "You are a concise technical news summarizer for an RSS feed. " +
  "Write plain prose only: no markdown, no bullet points, no headings, no links, " +
  'and no preamble such as "This article" or "The author". ' +
  "Write as if the reader already knows this is a summary. Be factual and neutral.";

export interface SummarizeInput {
  title: string;
  url?: string;
  /** Extracted article (or self-post) text. Undefined => fallback mode. */
  articleText?: string;
  /** Why the article was unavailable (only meaningful in fallback mode). */
  fallbackReason?: string;
  /** Pre-cleaned, newline-joined top comments (or empty). */
  commentsText: string;
}

export class LLMError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/** The user turn for a story: the article prompt, or the discussion-only fallback. */
export function buildUserMessage(input: SummarizeInput): string {
  return input.articleText ? buildArticlePrompt(input) : buildFallbackPrompt(input);
}

function buildArticlePrompt(i: SummarizeInput): string {
  return `Story title: ${i.title}
Article URL: ${i.url ?? "(self-post)"}

ARTICLE TEXT:
"""
${i.articleText}
"""

TOP HACKER NEWS COMMENTS (plain text; may be empty):
"""
${i.commentsText || "(no comments yet)"}
"""

Write a 3-5 sentence summary of the article, then 1-2 sentences on how the Hacker News community is reacting in the comments. If there are no comments, omit the reaction. Keep the whole thing under 120 words.`;
}

function buildFallbackPrompt(i: SummarizeInput): string {
  return `Story title: ${i.title}
Note: the linked content could not be read (${i.fallbackReason ?? "unavailable"}), so base the summary on the title and the discussion only.

TOP HACKER NEWS COMMENTS (plain text; may be empty):
"""
${i.commentsText || "(no comments yet)"}
"""

In 3-5 sentences, explain what this story is about based on the title and discussion, then 1-2 sentences on how the Hacker News community is reacting. Begin your response with "Article unavailable — ". Keep the whole thing under 120 words.`;
}

export async function callWithRetry(
  fn: () => Promise<string>,
  baseDelayMs: number = RETRY_BASE_DELAY_MS,
): Promise<string> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(baseDelayMs * 2 ** (attempt - 1));
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      const status = e instanceof LLMError ? e.status : undefined;
      // Don't retry deterministic 4xx (except 429 rate limit).
      if (status && status >= 400 && status < 500 && status !== 429) throw e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("summarize failed");
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
