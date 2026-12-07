import { batchWithFallback, partialFailure, summarizeOutcomes } from '@/utils/batchWithFallback';
import { requestInPage } from '@/utils/requestInPage';
import { RETRY_SAFE, withRetry } from '@/utils/retry';

const OWNER_SWAP_CHUNK_SIZE = 100;

/**
 * Move ownership with a bulk add-owner call followed by a bulk remove-owner call,
 * in chunks. A chunk Domo refuses falls back to one item at a time, so a single
 * object that can't be transferred is reported alone, and one whose new owner
 * was added but whose old owner wasn't removed is reported as partial.
 * @param {Array<string|number>} ids
 * @param {Object} options
 * @param {(chunk: Array<string|number>) => {body: any, method: string, url: string}} options.add
 * @param {(chunk: Array<string|number>) => {body: any, method: string, url: string}} options.remove
 * @param {number|null} [options.tabId]
 * @returns {Promise<{errors: Array, failed: number, succeeded: number}>}
 */
export async function swapOwnersInChunks(ids, { add, remove, tabId = null }) {
  const send = async (chunk) => {
    const addRequest = add(chunk);
    await withRetry(() => requestInPage(addRequest.url, addRequest, tabId), { profile: RETRY_SAFE });
    const removeRequest = remove(chunk);
    try {
      await withRetry(() => requestInPage(removeRequest.url, removeRequest, tabId), { profile: RETRY_SAFE });
    } catch (error) {
      throw partialFailure(error, 'The new owner was added, but the old owner could not be removed');
    }
  };
  const outcomes = await batchWithFallback(ids, {
    chunkSize: OWNER_SWAP_CHUNK_SIZE,
    sendBatch: send,
    sendOne: (id) => send([id])
  });
  return summarizeOutcomes(outcomes);
}
