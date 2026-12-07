/**
 * Build an Error that keeps the `status` and `retryAfter` of a failed page-side
 * request, for a result-returning injected function whose caller throws.
 * @param {string} message
 * @param {{retryAfter?: any, status?: number}|null|undefined} result
 * @returns {Error}
 */
export function httpError(message, result) {
  const error = new Error(message);
  if (result?.retryAfter != null) error.retryAfter = result.retryAfter;
  if (result?.status != null) error.status = result.status;
  return error;
}
