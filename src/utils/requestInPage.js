import { executeInPage } from '@/utils/executeInPage';

/**
 * Send one JSON request from the page, with Domo's auth, and throw on a failed
 * response with its `status` and `retryAfter` set. One request per injection
 * keeps a retry of it from repeating anything else, which is what lets bulk
 * writes chunk, retry and fall back from the extension side.
 * @param {string} url - A same-origin path such as `/api/content/v1/cards/owners/add`.
 * @param {Object} [options]
 * @param {any} [options.body] - Serialized as JSON when present.
 * @param {string} [options.method='GET']
 * @param {number|null} [tabId]
 * @returns {Promise<any>} The parsed JSON body, or null when there is none.
 */
export async function requestInPage(url, { body, method = 'GET' } = {}, tabId = null) {
  return executeInPage(
    async (url, method, hasBody, body) => {
      const response = await fetch(url, {
        body: hasBody ? JSON.stringify(body) : undefined,
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        method
      });
      const text = await response.text().catch(() => '');
      if (!response.ok) {
        let reason = '';
        try {
          const parsed = JSON.parse(text);
          reason = parsed?.message || parsed?.error || '';
        } catch {
          // Not JSON, so the status alone names the failure.
        }
        const error = new Error(reason ? `HTTP ${response.status}: ${reason}` : `HTTP ${response.status}`);
        error.status = response.status;
        error.retryAfter = response.headers.get('Retry-After');
        throw error;
      }
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    },
    [url, method, body !== undefined, body ?? null],
    tabId
  );
}
