/**
 * For GETs and idempotent writes: retries a throttle (429), a gateway or
 * availability error (502, 503, 504), and a network failure.
 */
export const RETRY_SAFE = Object.freeze({ name: 'RETRY_SAFE', retryNetworkErrors: true, statuses: [429, 502, 503, 504] });

/**
 * For writes that create something or are otherwise not repeatable: retries only
 * a 429, the one response that guarantees the server refused the request before
 * acting on it.
 */
export const RETRY_REJECTED = Object.freeze({ name: 'RETRY_REJECTED', retryNetworkErrors: false, statuses: [429] });

const MAX_RETRY_AFTER_MS = 60_000;

/**
 * A gate that every `withRetry` call waits on before each attempt. A 429 means
 * the whole instance is throttling us, so it pushes `resumeAt` out and every
 * other request in flight pauses with it instead of retrying in lockstep.
 * @returns {{resumeAt: number}}
 */
export function createBackoffGate() {
  return { resumeAt: 0 };
}

const sharedGate = createBackoffGate();

/**
 * `getFailure` for an injected function that reports failure as
 * `{ success: false, error, status, retryAfter }` (or `ok: false`) instead of
 * throwing. A skipped result is not a failure, and one with no status or
 * network-error name is never retryable, so it comes back as is.
 * @param {any} result
 * @returns {{message: string, name?: string, retryAfter?: any, status?: number}|null}
 */
export function getResultFailure(result) {
  if (!result || typeof result !== 'object' || result.skipped) return null;
  if (result.success !== false && result.ok !== false) return null;
  return { message: result.error, name: result.name, retryAfter: result.retryAfter, status: result.status };
}

/**
 * Parse a `Retry-After` header value, in delta-seconds or as an HTTP date.
 * @param {string|number|null|undefined} value
 * @param {number} [now=Date.now()]
 * @returns {number|null} The wait in milliseconds, or null when absent or unparseable.
 */
export function parseRetryAfter(value, now = Date.now()) {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
  const date = Date.parse(text);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - now);
}

/**
 * Run `fn` and retry it on the failures its profile allows, with exponential
 * backoff and full jitter. A `Retry-After` from the server wins over the computed
 * delay; one above 60 seconds stops the retries instead of stalling the run.
 *
 * `fn` normally wraps a whole `executeInPage` call, so the profile has to suit
 * every request inside that injected function: a retry repeats all of it.
 *
 * Failures are read from a thrown error's `status` and `retryAfter`. A call that
 * reports failure in its result instead (`{ success: false, status }`) passes
 * `getFailure`, which returns `{ status, retryAfter }` for a failed result and a
 * falsy value otherwise; such a result is returned, not thrown, once retries end.
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @param {Object} options
 * @param {typeof RETRY_SAFE} options.profile - RETRY_SAFE or RETRY_REJECTED. Required: nothing retries by default.
 * @param {number} [options.attempts=4] - Total attempts, including the first.
 * @param {number} [options.baseDelayMs=500]
 * @param {number} [options.maxDelayMs=15000]
 * @param {(result: T) => ({status?: number, retryAfter?: any}|null|undefined|false)} [options.getFailure]
 * @param {{resumeAt: number}|null} [options.gate] - Defaults to the shared gate; null opts out.
 * @returns {Promise<T>}
 */
export async function withRetry(
  fn,
  { attempts = 4, baseDelayMs = 500, gate = sharedGate, getFailure, maxDelayMs = 15000, profile } = {}
) {
  if (!profile?.statuses) throw new Error('withRetry needs a retry profile.');

  for (let attempt = 1; ; attempt++) {
    await waitForGate(gate);

    let failure;
    let outcome;
    try {
      const result = await fn();
      const reported = getFailure?.(result);
      if (!reported) return result;
      failure = reported;
      outcome = { result };
    } catch (error) {
      failure = error;
      outcome = { error };
    }

    const finish = (message) => {
      if (outcome.error) {
        if (!message) throw outcome.error;
        const error = new Error(message);
        error.status = outcome.error.status;
        error.retryAfter = outcome.error.retryAfter;
        throw error;
      }
      if (!message || !outcome.result || typeof outcome.result !== 'object') return outcome.result;
      return { ...outcome.result, error: message };
    };

    if (attempt >= attempts || !isRetryable(failure, profile)) return finish();

    const retryAfterMs = parseRetryAfter(failure?.retryAfter);
    if (retryAfterMs != null && retryAfterMs > MAX_RETRY_AFTER_MS) {
      return finish(
        `Domo is rate limiting requests and asked to wait ${formatWait(retryAfterMs)} before retrying, so the request was stopped.`
      );
    }
    const delayMs = retryAfterMs ?? Math.random() * Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
    if (failure?.status === 429 && gate) gate.resumeAt = Math.max(gate.resumeAt, Date.now() + delayMs);
    await sleep(delayMs);
  }
}

function formatWait(ms) {
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 120) return `${seconds} seconds`;
  return `${Math.ceil(seconds / 60)} minutes`;
}

// A failed fetch inside the page rejects with a TypeError and never gets a status.
function isNetworkError(failure) {
  if (failure?.status != null) return false;
  return failure?.name === 'TypeError' && /fetch|network/i.test(String(failure?.message ?? ''));
}

function isRetryable(failure, profile) {
  const status = Number(failure?.status);
  if (profile.statuses.includes(status)) return true;
  return profile.retryNetworkErrors && isNetworkError(failure);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForGate(gate) {
  while (gate && gate.resumeAt > Date.now()) {
    await sleep(gate.resumeAt - Date.now());
  }
}
