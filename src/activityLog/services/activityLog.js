import { executeInPage } from '@/utils/executeInPage';

// A user-scoped count with no object scope can take tens of seconds for a busy account, so don't block on it.
export async function getActivityLogCount({ end, eventType, objectId, objectType, start, tabId, user } = {}) {
  return executeInPage(
    async (objectType, objectId, eventType, user, start, end) => {
      const queryParams = new URLSearchParams();
      if (objectType) queryParams.append('objectType', objectType);
      if (objectId) queryParams.append('objectId', objectId);
      if (eventType) queryParams.append('eventType', eventType);
      if (user) queryParams.append('user', user);
      queryParams.append('start', start);
      queryParams.append('end', end);

      const response = await fetch(`/api/audit/v1/user-audits/count?${queryParams.toString()}`);
      if (!response.ok) {
        const error = new Error(`Failed to fetch activity log count. HTTP status: ${response.status}`);
        error.status = response.status;
        throw error;
      }
      const data = await response.json();
      return data?.count ?? 0;
    },
    [
      objectType ?? null,
      objectId ?? null,
      eventType ?? null,
      user ?? null,
      start ?? new Date('2008-01-01').getTime(),
      end ?? Date.now()
    ],
    tabId
  );
}

/**
 * Get activity log events from the Domo Audit API
 * @param {Object} params
 * @param {boolean} [params.includeCount=true] - When false, skips the count request and returns `total: null`
 * @param {number} [params.limit=50] - Number of events to fetch (max 1000)
 * @param {number} [params.offset=0] - Offset for pagination
 * @param {string} [params.objectType] - Filter by object type (e.g., 'DATASET', 'CARD', 'PAGE')
 * @param {string} [params.objectId] - Filter by specific object ID
 * @param {string} [params.eventType] - Filter by event type
 * @param {string} [params.user] - Filter by user ID
 * @param {number} params.tabId - The tab ID where the Domo page is open (for credentials)
 * @returns {Promise<{events: Array, total: number|null, limit: number, offset: number}>}
 */
export async function getActivityLogForObject({
  end,
  eventType,
  includeCount = true,
  limit = 50,
  objectId,
  objectType,
  offset = 0,
  start,
  tabId,
  user
} = {}) {
  const serializableArgs = [
    limit ?? 50,
    offset ?? 0,
    objectType ?? null,
    objectId ?? null,
    eventType ?? null,
    user ?? null,
    start ?? new Date('2008-01-01').getTime(),
    end ?? Date.now(),
    includeCount
  ];

  return executeInPage(
    async (limit, offset, objectType, objectId, eventType, user, start, end, includeCount) => {
      const queryParams = new URLSearchParams();
      queryParams.append('limit', limit.toString());
      queryParams.append('offset', offset.toString());

      if (objectType) queryParams.append('objectType', objectType);
      if (objectId) queryParams.append('objectId', objectId);
      if (eventType) queryParams.append('eventType', eventType);
      if (user) queryParams.append('user', user);
      if (start) queryParams.append('start', start);
      if (end) queryParams.append('end', end);

      const [countResponse, eventsResponse] = await Promise.all([
        includeCount ? fetch(`/api/audit/v1/user-audits/count?${queryParams.toString()}`) : null,
        fetch(`/api/audit/v1/user-audits?${queryParams.toString()}`)
      ]);

      if (countResponse && !countResponse.ok) {
        const error = new Error(`Failed to fetch activity log count. HTTP status: ${countResponse.status}`);
        error.status = countResponse.status;
        error.retryAfter = countResponse.headers.get('Retry-After');
        throw error;
      }
      if (!eventsResponse.ok) {
        const error = new Error(`Failed to fetch activity log events. HTTP status: ${eventsResponse.status}`);
        error.status = eventsResponse.status;
        error.retryAfter = eventsResponse.headers.get('Retry-After');
        throw error;
      }

      const countData = countResponse ? await countResponse.json() : null;
      const data = await eventsResponse.json();

      return {
        events: Array.isArray(data) ? data : [],
        limit,
        offset,
        total: countResponse ? (countData?.count ?? 0) : null
      };
    },
    serializableArgs,
    tabId
  );
}

/**
 * Get the list of possible event types for a given object type
 * @param {string} objectType - The object type ID (e.g., 'DATASET', 'CARD', 'PAGE')
 * @param {number} tabId - The tab ID where the Domo page is open (for credentials)
 * @returns {Promise<Array<{type: string, translation: string}>>}
 */
export async function getEventTypesForObjectType(objectType, tabId) {
  return executeInPage(
    async (objectType) => {
      const response = await fetch(`/api/audit/v1/user-audits/objectTypes/${encodeURIComponent(objectType)}/eventTypes`);
      if (!response.ok) {
        const error = new Error(`Failed to fetch event types. HTTP status: ${response.status}`);
        error.status = response.status;
        throw error;
      }
      return response.json();
    },
    [objectType],
    tabId
  );
}
