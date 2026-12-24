export class TimeoutError extends Error {}

/**
 * Run `fn`, rejecting with a TimeoutError once `ms` has passed. The signal cancels calls that accept one; the
 * race also frees the caller from calls that don't, which carry on unobserved.
 */
export async function withTimeout<T>(
  what: string,
  ms: number,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new TimeoutError(`${what} timed out after ${ms} ms`);
      reject(err);
      controller.abort(err);
    }, ms);
  });
  try {
    return await Promise.race([fn(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
