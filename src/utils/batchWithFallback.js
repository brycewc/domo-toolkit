import { promisePool } from '@/utils/promisePool';
import { withRetry } from '@/utils/retry';

/**
 * Send items to a bulk endpoint in chunks, and when a chunk fails in a way that
 * points at one of its items, resend that chunk's items one at a time so the bad
 * item is reported alone instead of failing everything sent with it.
 *
 * `sendBatch(chunk)` and `sendOne(item)` throw on failure, with the error's
 * `status` set. Either can mark the error `partial = true` when the call got part
 * way (an owner added but the old one not removed); that is carried into the
 * outcome. With `profile` set, each send runs through `withRetry`; leave it unset
 * when the send retries its own requests.
 *
 * @template T
 * @param {T[]} items
 * @param {Object} options
 * @param {number} options.chunkSize
 * @param {(chunk: T[], chunkIndex: number) => Promise<any>} options.sendBatch
 * @param {(item: T) => Promise<any>} [options.sendOne] - Omit to never fall back.
 * @param {import('@/utils/retry').RETRY_SAFE} [options.profile]
 * @param {(error: any, chunk: T[]) => boolean} [options.canFallBack] - Defaults to a definite 4xx other than 429.
 * @param {number} [options.concurrency=1] - Chunks in flight at once; bulk endpoints are the heavy ones.
 * @param {(done: number, total: number) => void} [options.onProgress] - Called in items as each chunk finishes.
 * @returns {Promise<Array<{error: any, item: T, ok: boolean, partial?: boolean}>>} One outcome per item, in input order.
 */
export async function batchWithFallback(
  items,
  { canFallBack = isDefiniteClientError, chunkSize, concurrency = 1, onProgress, profile, sendBatch, sendOne }
) {
  const send = (thunk) => (profile ? withRetry(thunk, { profile }) : thunk());
  const chunks = [];
  for (let i = 0; i < items.length; i += chunkSize) chunks.push(items.slice(i, i + chunkSize));

  let done = 0;
  const settled = await promisePool(
    chunks.map((chunk, chunkIndex) => async () => {
      let outcomes;
      try {
        await send(() => sendBatch(chunk, chunkIndex));
        outcomes = chunk.map((item) => ({ error: null, item, ok: true }));
      } catch (error) {
        if (sendOne && chunk.length > 1 && canFallBack(error, chunk)) {
          outcomes = [];
          for (const item of chunk) {
            try {
              await send(() => sendOne(item));
              outcomes.push({ error: null, item, ok: true });
            } catch (itemError) {
              outcomes.push(failedOutcome(item, itemError));
            }
          }
        } else {
          outcomes = chunk.map((item) => failedOutcome(item, error));
        }
      }
      done += chunk.length;
      onProgress?.(done, items.length);
      return outcomes;
    }),
    { concurrency }
  );

  return settled.flatMap((result) => result.value);
}

/**
 * A 4xx other than 429 says the request itself was refused, usually because of
 * one item in it. A 429 that outlasted its retries, or a 5xx, says the instance is
 * struggling, and sending each item on its own would only make that worse.
 * @param {any} error
 * @returns {boolean}
 */
export function isDefiniteClientError(error) {
  const status = Number(error?.status);
  return status >= 400 && status < 500 && status !== 429;
}

/**
 * Wrap the error from the second step of a two-step write whose first step
 * landed, so its outcome is reported as partial rather than as a clean failure.
 * @param {any} error - The second step's error; its status and retryAfter are kept.
 * @param {string} message - What did and didn't happen, without a trailing period.
 * @returns {Error}
 */
export function partialFailure(error, message) {
  const wrapped = new Error(`${message}: ${error?.message ?? error}`);
  wrapped.partial = true;
  if (error?.retryAfter != null) wrapped.retryAfter = error.retryAfter;
  if (error?.status != null) wrapped.status = error.status;
  return wrapped;
}

/**
 * Fold per-item outcomes into the `{ errors, failed, succeeded }` result the
 * transfer and share logs read. A partial outcome counts as failed, with its
 * message saying what landed.
 * @template T
 * @param {Array<{error: any, item: T, ok: boolean, partial?: boolean}>} outcomes
 * @param {(item: T) => any} [idOf] - Defaults to the item itself.
 * @returns {{errors: Array<{error: string, id: any, partial?: boolean}>, failed: number, succeeded: number}}
 */
export function summarizeOutcomes(outcomes, idOf = (item) => item) {
  const errors = [];
  let succeeded = 0;
  for (const outcome of outcomes) {
    if (outcome.ok) {
      succeeded++;
      continue;
    }
    const entry = { error: outcome.error?.message ?? String(outcome.error), id: idOf(outcome.item) };
    if (outcome.partial) entry.partial = true;
    errors.push(entry);
  }
  return { errors, failed: errors.length, succeeded };
}

function failedOutcome(item, error) {
  const outcome = { error, item, ok: false };
  if (error?.partial) outcome.partial = true;
  return outcome;
}
