import { DEPENDENCY_FETCH_CONCURRENCY } from '@/utils/constants';

/**
 * Run an array of thunks (functions returning promises) with bounded concurrency,
 * settling each so one rejected task never stops the others. Results come back in
 * input order as PromiseSettledResult objects.
 * @param {Array<() => Promise<any>>} tasks - Thunks to run.
 * @param {Object} [options]
 * @param {number} [options.concurrency=6] - The most tasks in flight at once.
 * @param {(result: PromiseSettledResult<any>, index: number, doneCount: number) => void} [options.onSettled]
 *   Called as each task settles, with its result, its input index, and the running count of settled tasks.
 * @returns {Promise<PromiseSettledResult<any>[]>} Settled results in input order.
 */
export async function promisePool(tasks, { concurrency = DEPENDENCY_FETCH_CONCURRENCY, onSettled } = {}) {
  const results = new Array(tasks.length);
  let doneCount = 0;
  let index = 0;
  async function runNext() {
    while (index < tasks.length) {
      const i = index++;
      let result;
      try {
        result = { status: 'fulfilled', value: await tasks[i]() };
      } catch (error) {
        result = { reason: error, status: 'rejected' };
      }
      results[i] = result;
      doneCount++;
      onSettled?.(result, i, doneCount);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, runNext));
  return results;
}
