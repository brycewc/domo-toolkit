import { batchWithFallback, summarizeOutcomes } from '@/utils/batchWithFallback';
import { executeInPage } from '@/utils/executeInPage';
import { RETRY_SAFE } from '@/utils/retry';

import { getUserGroups, getUserName } from './users';

/**
 * Delete a DataFlow and all its output datasets.
 * Deletes outputs first, then the dataflow itself.
 * @param {Object} params
 * @param {string} params.dataflowId - The DataFlow ID
 * @param {Array} params.outputs - Array of output objects with dataSourceId
 * @param {number} [params.tabId] - Optional Chrome tab ID
 * @returns {Promise<Object>} Result with success/status info
 */
export async function deleteDataflowAndOutputs({ dataflowId, outputs, tabId = null }) {
  return executeInPage(
    async (dataflowId, outputs) => {
      const outputIds = outputs.map((o) => o.dataSourceId).filter(Boolean);

      // Step 1: Delete all output datasets
      if (outputIds.length > 0) {
        const results = await Promise.allSettled(
          outputIds.map((id) => fetch(`/api/data/v3/datasources/${id}`, { method: 'DELETE' }))
        );

        const failures = results.filter((r) => r.status === 'rejected' || !r.value?.ok);
        if (failures.length > 0) {
          return {
            datasetsDeleted: outputIds.length - failures.length,
            datasetsFailed: failures.length,
            success: false
          };
        }
      }

      // Step 2: Delete the dataflow
      const response = await fetch(`/api/dataprocessing/v1/dataflows/${dataflowId}`, {
        method: 'DELETE'
      });

      if (!response.ok) {
        return {
          datasetsDeleted: outputIds.length,
          statusCode: response.status,
          success: false
        };
      }

      return {
        datasetsDeleted: outputIds.length,
        success: true
      };
    },
    [dataflowId, outputs],
    tabId
  );
}

/**
 * Delete a DataFlow along with both its output and its input datasets. The
 * outputs go first, then the dataflow, then the inputs: Domo rejects deleting a
 * dataset a live dataflow still reads, so the inputs can only go once the
 * dataflow itself is gone.
 *
 * An output failure stops everything before the dataflow is touched, the same as
 * `deleteDataflowAndOutputs`, so a half-emptied dataflow is never left behind.
 * Input failures are counted rather than aborted on: by then the dataflow and
 * its outputs are already gone, so an input another object still holds onto
 * simply stays. `success` therefore reports the dataflow and its outputs only;
 * callers must check `inputsFailed` for leftover inputs.
 *
 * A dataset that is both an input and an output (a dataflow that appends to
 * itself) is deleted once, in the output step, and skipped in the input step.
 * @param {Object} params
 * @param {string} params.dataflowId - The DataFlow ID
 * @param {Array} params.inputs - Array of input objects with dataSourceId
 * @param {Array} params.outputs - Array of output objects with dataSourceId
 * @param {number} [params.tabId] - Optional Chrome tab ID
 * @returns {Promise<{datasetsDeleted: number, datasetsFailed?: number, inputsDeleted: number,
 *   inputsFailed: number, statusCode?: number, success: boolean}>}
 */
export async function deleteDataflowWithInputsAndOutputs({ dataflowId, inputs, outputs, tabId = null }) {
  return executeInPage(
    async (dataflowId, inputs, outputs) => {
      const outputIds = [
        ...new Set(
          outputs
            .map((o) => o.dataSourceId)
            .filter(Boolean)
            .map(String)
        )
      ];
      const inputIds = [
        ...new Set(
          inputs
            .map((i) => i.dataSourceId)
            .filter(Boolean)
            .map(String)
        )
      ].filter((id) => !outputIds.includes(id));

      // Step 1: Delete all output datasets
      if (outputIds.length > 0) {
        const results = await Promise.allSettled(
          outputIds.map((id) => fetch(`/api/data/v3/datasources/${id}`, { method: 'DELETE' }))
        );

        const failures = results.filter((r) => r.status === 'rejected' || !r.value?.ok);
        if (failures.length > 0) {
          return {
            datasetsDeleted: outputIds.length - failures.length,
            datasetsFailed: failures.length,
            inputsDeleted: 0,
            inputsFailed: 0,
            success: false
          };
        }
      }

      // Step 2: Delete the dataflow
      const response = await fetch(`/api/dataprocessing/v1/dataflows/${dataflowId}`, {
        method: 'DELETE'
      });

      if (!response.ok) {
        return {
          datasetsDeleted: outputIds.length,
          inputsDeleted: 0,
          inputsFailed: 0,
          statusCode: response.status,
          success: false
        };
      }

      // Step 3: Delete the input datasets, now that this dataflow no longer reads them
      let inputsFailed = 0;
      if (inputIds.length > 0) {
        const results = await Promise.allSettled(
          inputIds.map((id) => fetch(`/api/data/v3/datasources/${id}`, { method: 'DELETE' }))
        );
        inputsFailed = results.filter((r) => r.status === 'rejected' || !r.value?.ok).length;
      }

      return {
        datasetsDeleted: outputIds.length,
        inputsDeleted: inputIds.length - inputsFailed,
        inputsFailed,
        success: true
      };
    },
    [dataflowId, inputs, outputs],
    tabId
  );
}

/**
 * Get the full detail of a DataFlow (including actions/tiles)
 * @param {string} dataflowId - The DataFlow ID
 * @param {number} [tabId] - Optional Chrome tab ID
 * @param {string} [versionId] - Optional version ID; when set, returns that historical version's
 *   definition (unwrapped from the v2 versions response) instead of the live one
 * @returns {Promise<Object>} The dataflow definition JSON (actions/inputs/outputs at top level)
 */
export async function getDataflowDetail(dataflowId, tabId = null, versionId = null) {
  return executeInPage(
    async (dataflowId, versionId) => {
      // The live definition comes from the v1 endpoint with actions/inputs/outputs at the top
      // level. A specific version comes from the v2 versions endpoint, which wraps that same
      // definition under `dataFlow` alongside version metadata. Unwrap it (and carry the
      // human-friendly versionNumber onto the definition) so callers always get one shape.
      const url = versionId
        ? `/api/dataprocessing/v2/dataflows/${dataflowId}/versions/${versionId}`
        : `/api/dataprocessing/v1/dataflows/${dataflowId}`;
      const response = await fetch(url, {
        credentials: 'include',
        method: 'GET'
      });

      if (!response.ok) {
        const error = new Error(`Failed to fetch dataflow: HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }

      const json = await response.json();
      if (!versionId) {
        return json;
      }
      const definition = json.dataFlow || {};
      definition.versionNumber = json.versionNumber;
      return definition;
    },
    [dataflowId, versionId],
    tabId
  );
}

/**
 * Get the DataFlow ID for a given output DataSet (reverse lookup).
 * Only applicable when the DataSet is an output of a DataFlow.
 * @param {string} datasetId - The DataSet UUID
 * @param {number} [tabId] - Optional Chrome tab ID
 * @returns {Promise<string>} The DataFlow ID
 * @throws {Error} If the dataflow cannot be fetched
 */
export async function getDataflowForOutputDataset(datasetId, tabId = null) {
  const fetchLogic = async (datasetId) => {
    const response = await fetch(
      `/api/dataprocessing/v2/dataflows/${datasetId}?populateActions=false&excludeFields=executionCount`
    );

    if (!response.ok) {
      const error = new Error(`Failed to fetch DataFlow for DataSet ${datasetId}. HTTP status: ${response.status}`);
      error.status = response.status;
      throw error;
    }

    const data = await response.json();

    if (!data.id) {
      throw new Error(`No DataFlow ID returned for DataSet ${datasetId}`);
    }

    return data.id.toString();
  };

  return await executeInPage(fetchLogic, [datasetId], tabId);
}

/**
 * Get the current user's permission for a DataFlow.
 * @param {string} dataflowId - The DataFlow ID
 * @param {number} [tabId] - Optional Chrome tab ID
 * @returns {Promise<Object|null>} Permission object (e.g. { mask: 515 }) or null
 */
export async function getDataflowPermission(dataflowId, tabId = null) {
  return executeInPage(
    async (dataflowId) => {
      const response = await fetch('/api/dataprocessing/v1/dataflows/bulk/flowPermissions', {
        body: JSON.stringify({ dataFlowIds: [dataflowId] }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST'
      });
      if (!response.ok) return null;
      const data = await response.json();
      return data?.permissions?.[0]?.permission || null;
    },
    [dataflowId],
    tabId
  );
}

/**
 * Get all dataflows owned by a user, excluding deleted ones.
 * @param {number} userId - The Domo user ID
 * @param {number|null} tabId - Optional Chrome tab ID
 * @returns {Promise<Array<{id: string, name: string}>>}
 */
export async function getOwnedDataflows(userId, tabId = null) {
  return executeInPage(
    async (userId) => {
      const allDataflows = [];
      const count = 100;
      let moreData = true;
      let offset = 0;

      while (moreData) {
        const response = await fetch('/api/search/v1/query', {
          body: JSON.stringify({
            count,
            entities: ['DATAFLOW'],
            filters: [
              {
                field: 'owned_by_id',
                filterType: 'term',
                value: userId
              }
            ],
            offset,
            query: '*'
          }),
          headers: { 'Content-Type': 'application/json' },
          method: 'POST'
        });
        if (!response.ok) {
          const error = new Error(`HTTP ${response.status}`);
          error.status = response.status;
          throw error;
        }
        const data = await response.json();

        if (data.searchObjects && data.searchObjects.length > 0) {
          allDataflows.push(
            ...data.searchObjects.map((d) => ({
              id: d.databaseId,
              name: d.winnerText || d.databaseId.toString()
            }))
          );
          offset += count;
          if (data.searchObjects.length < count) moreData = false;
        } else {
          moreData = false;
        }
      }

      // The search index keeps stale entries whose indexed `deleted` still
      // reads false, so deletion has to be re-read live. Only ids reported
      // deleted are dropped; an omitted id stays, never hiding a real dataflow.
      const batchSize = 100;
      const batches = [];
      for (let i = 0; i < allDataflows.length; i += batchSize) {
        batches.push(allDataflows.slice(i, i + batchSize));
      }

      const verified = await Promise.all(
        batches.map(async (batch) => {
          try {
            const params = batch.map((d) => `dataFlowId=${encodeURIComponent(d.id)}`).join('&');
            const response = await fetch(`/api/dataprocessing/v1/dataflows/search?${params}`);
            if (!response.ok) return batch;
            const objects = await response.json();
            if (!Array.isArray(objects)) return batch;
            const deletedIds = new Set(objects.filter((o) => o.deleted).map((o) => String(o.databaseId)));
            return batch.filter((d) => !deletedIds.has(String(d.id)));
          } catch {
            return batch;
          }
        })
      );

      return verified.flat();
    },
    [userId],
    tabId
  );
}

/**
 * Read the current tags on a DataFlow and a set of its datasets in one pass.
 *
 * The caller edits a single shared tag set and we write each object back with a
 * full-replacement, so the "current" tags we read here are the baseline the new
 * list is computed against. That makes an accurate read safety-critical: a wrong
 * or missing read would clobber an object's real tags on save. So a hard read
 * failure throws (the view surfaces it and offers retry), and any dataset the
 * bulk endpoint omits is simply left out of the returned map rather than
 * defaulted to empty, so the view can treat it as unreadable and never write it.
 *
 * @param {Object} params
 * @param {string} params.dataflowId - The DataFlow ID
 * @param {string[]} params.datasetIds - DataSet UUIDs to read (inputs and/or outputs)
 * @param {number} [params.tabId] - Optional Chrome tab ID
 * @returns {Promise<{dataflow: string[], datasets: {[id: string]: string[]}}>}
 */
export async function getTagsForDataflowAndDatasets({ dataflowId, datasetIds = [], tabId = null }) {
  return executeInPage(
    async (dataflowId, datasetIds) => {
      const dfResponse = await fetch(`/api/dataprocessing/v1/dataflows/${dataflowId}/tags`);
      if (!dfResponse.ok) {
        const error = new Error(`Failed to read dataflow tags: HTTP ${dfResponse.status}`);
        error.status = dfResponse.status;
        throw error;
      }
      const dfData = await dfResponse.json();
      const dataflow = Array.isArray(dfData?.tags) ? dfData.tags : [];

      const datasets = {};
      if (datasetIds.length > 0) {
        const dsResponse = await fetch('/api/data/v3/datasources/bulk', {
          body: JSON.stringify(datasetIds),
          headers: { 'Content-Type': 'application/json' },
          method: 'POST'
        });
        if (!dsResponse.ok) {
          const error = new Error(`Failed to read dataset tags: HTTP ${dsResponse.status}`);
          error.status = dsResponse.status;
          throw error;
        }
        const dsData = await dsResponse.json();
        // The bulk endpoint returns each dataset's tags as an escaped JSON string
        // (e.g. "[\"Analytics\"]"), not a real array, so parse each one.
        for (const ds of dsData?.dataSources || []) {
          let tags;
          try {
            const parsed = JSON.parse(ds.tags || '[]');
            tags = Array.isArray(parsed) ? parsed : [];
          } catch {
            tags = [];
          }
          datasets[ds.id] = tags;
        }
      }

      return { dataflow, datasets };
    },
    [dataflowId, datasetIds],
    tabId
  );
}

/**
 * Get tag suggestions for autocomplete: every tag used across datasets and
 * dataflows in the instance, with usage counts, sorted most-used first.
 * Best-effort: returns an empty list on any failure so the editor falls back to
 * free text.
 * @param {number} [tabId] - Optional Chrome tab ID
 * @returns {Promise<Array<{count: number, value: string}>>}
 */
export async function getTagSuggestions(tabId = null) {
  return executeInPage(
    async () => {
      try {
        const response = await fetch('/api/search/v1/query', {
          body: JSON.stringify({
            count: 0,
            entities: ['dataset', 'dataflow'],
            facetValuesToInclude: ['TAG'],
            query: '*'
          }),
          headers: { 'Content-Type': 'application/json' },
          method: 'POST'
        });
        if (!response.ok) return [];
        const data = await response.json();
        const values = data?.facetMap?.TAG?.facetValues || [];
        return values
          .map((v) => ({ count: v.count || 0, value: v.value }))
          .filter((v) => v.value)
          .sort((a, b) => b.count - a.count);
      } catch {
        return [];
      }
    },
    [],
    tabId
  );
}

/**
 * Write a tag list to a DataFlow and/or a set of datasets (full replacement each).
 * Each object is written independently and a failure on one is recorded without
 * aborting the rest, mirroring the bulk-result shape used elsewhere.
 * @param {Object} params
 * @param {{id: string, name: string, tags: string[]}|null} params.dataflow - The dataflow to write, or null to skip
 * @param {Array<{id: string, name: string, tags: string[]}>} params.datasets - DataSets to write
 * @param {number} [params.tabId] - Optional Chrome tab ID
 * @returns {Promise<{errors: Array<{error: string, id: string, name: string}>, failed: number, succeeded: number}>}
 */
export async function setTagsForObjects({ dataflow = null, datasets = [], tabId = null }) {
  return executeInPage(
    async (dataflow, datasets) => {
      const errors = [];
      let failed = 0;
      let succeeded = 0;

      if (dataflow) {
        try {
          const response = await fetch(`/api/dataprocessing/v1/dataflows/${dataflow.id}/tags`, {
            body: JSON.stringify({ flowId: Number(dataflow.id), tags: dataflow.tags }),
            headers: { 'Content-Type': 'application/json' },
            method: 'PUT'
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          succeeded++;
        } catch (error) {
          errors.push({ error: error.message, id: dataflow.id, name: dataflow.name });
          failed++;
        }
      }

      for (const ds of datasets) {
        try {
          // The single-dataset tags write takes a bare JSON array as its body.
          const response = await fetch(`/api/data/ui/v3/datasources/${ds.id}/tags`, {
            body: JSON.stringify(ds.tags),
            headers: { 'Content-Type': 'application/json' },
            method: 'POST'
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          succeeded++;
        } catch (error) {
          errors.push({ error: error.message, id: ds.id, name: ds.name });
          failed++;
        }
      }

      return { errors, failed, succeeded };
    },
    [dataflow, datasets],
    tabId
  );
}

/**
 * Ensure a user has access to every input dataset feeding the given dataflows.
 *
 * Owning a dataflow is useless if you can't read its inputs, so after a transfer
 * we grant the new owner read access to any input dataset they can't already
 * reach. "Can already reach" means either a direct USER grant on the dataset or
 * membership in a GROUP the dataset is shared with, so a user who inherits
 * access through a group is never granted a redundant direct share.
 *
 * Best-effort throughout: unreadable dataflow details, unreadable dataset
 * grants, and failed share calls are swallowed per item rather than thrown, so
 * one bad dataset never blocks sharing the rest. When a dataset's grants can't
 * be read at all, it defaults to being shared (the new owner should have access).
 *
 * @param {string[]} dataflowIds - The dataflows whose inputs to cover
 * @param {number} toUserId - The user who should end up with input access
 * @param {number|null} tabId - Optional Chrome tab ID
 * @returns {Promise<{alreadyHadAccess: number, failed: number, shared: number}>}
 */
export async function shareDataflowInputsWithOwner(dataflowIds, toUserId, tabId = null) {
  // Resolve the new owner's group memberships once, up front, so the in-page
  // step can treat group-inherited access the same as a direct grant. On
  // failure we proceed with no groups: at worst the user gets a redundant
  // direct share on a dataset they could already reach through a group.
  const groupIds = await getUserGroups(toUserId, tabId)
    .then((groups) => groups.map((g) => g.groupId))
    .catch(() => []);

  return executeInPage(
    async (dataflowIds, toUserId, groupIds) => {
      const toUserIdStr = String(toUserId);
      const groupIdSet = new Set(groupIds.map(String));

      // 1. Gather the unique input dataSourceIds across all transferred dataflows.
      const inputIds = new Set();
      await Promise.all(
        dataflowIds.map(async (id) => {
          try {
            const response = await fetch(`/api/dataprocessing/v1/dataflows/${id}`, { credentials: 'include' });
            if (!response.ok) return;
            const detail = await response.json();
            for (const input of detail.inputs || []) {
              if (input.dataSourceId) inputIds.add(input.dataSourceId);
            }
          } catch {
            // Skip this dataflow's inputs; the others still get covered.
          }
        })
      );
      if (inputIds.size === 0) return { alreadyHadAccess: 0, failed: 0, shared: 0 };

      // 2. For each input dataset, read its share grants and decide whether the
      //    new owner already has access (direct USER grant or via a group).
      const needsShare = [];
      let alreadyHadAccess = 0;
      await Promise.all(
        [...inputIds].map(async (datasetId) => {
          try {
            const response = await fetch(`/api/data/v3/datasources/${datasetId}/permissions`, { credentials: 'include' });
            if (!response.ok) {
              // Can't read grants: default to sharing rather than risk locking
              // the new owner out of an input they need.
              needsShare.push(datasetId);
              return;
            }
            const data = await response.json();
            const hasAccess = (data.list || []).some(
              (grant) =>
                (grant.type === 'USER' && String(grant.id) === toUserIdStr) ||
                (grant.type === 'GROUP' && groupIdSet.has(String(grant.id)))
            );
            if (hasAccess) {
              alreadyHadAccess++;
            } else {
              needsShare.push(datasetId);
            }
          } catch {
            needsShare.push(datasetId);
          }
        })
      );
      if (needsShare.length === 0) return { alreadyHadAccess, failed: 0, shared: 0 };

      // 3. Share the inputs the new owner can't yet reach, batched 50 per call.
      let failed = 0;
      let shared = 0;
      for (let i = 0; i < needsShare.length; i += 50) {
        const chunk = needsShare.slice(i, i + 50);
        try {
          const response = await fetch('/api/data/v1/ui/bulk/share', {
            body: JSON.stringify({
              bulkItems: { excludeIds: null, ids: chunk, query: null, type: 'DATA_SOURCE' },
              dataSourceShareEntity: {
                permissions: [{ accessLevel: 'CAN_VIEW', id: toUserIdStr, type: 'USER' }],
                sendEmail: false
              }
            }),
            headers: { 'Content-Type': 'application/json' },
            method: 'POST'
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          shared += chunk.length;
        } catch {
          failed += chunk.length;
        }
      }
      return { alreadyHadAccess, failed, shared };
    },
    [dataflowIds, toUserId, groupIds],
    tabId
  );
}

/**
 * Transfer dataflow ownership to a new user.
 * @param {string[]} dataflowIds - Array of dataflow IDs to transfer
 * @param {number} fromUserId - The current owner's user ID
 * @param {number} toUserId - The new owner's user ID
 * @param {number|null} tabId - Optional Chrome tab ID
 * @returns {Promise<{errors: Array, failed: number, succeeded: number}>}
 */
export async function transferDataflows(dataflowIds, fromUserId, toUserId, tabId = null) {
  // Resolve the source user's name for the tag, but never let that lookup block
  // the transfer: on failure we proceed untagged rather than aborting ownership.
  const fromUserName = await getUserName(fromUserId, tabId).catch(() => null);
  const send = (chunk) =>
    executeInPage(
      async (dataflowIds, toUserId, fromUserName) => {
        const response = await fetch('/api/dataprocessing/v1/dataflows/bulk/patch', {
          body: JSON.stringify({
            dataFlowIds: dataflowIds,
            responsibleUserId: toUserId
          }),
          headers: { 'Content-Type': 'application/json' },
          method: 'PUT'
        });
        if (!response.ok) {
          const error = new Error(`HTTP ${response.status}`);
          error.status = response.status;
          error.retryAfter = response.headers.get('Retry-After');
          throw error;
        }

        // Tag each transferred dataflow with its previous owner, 50 at a time.
        // Best-effort: ownership has already moved, so a failed tag must not fail it.
        if (fromUserName) {
          for (let i = 0; i < dataflowIds.length; i += 50) {
            try {
              await fetch('/api/dataprocessing/v1/dataflows/bulk/tag', {
                body: JSON.stringify({
                  dataFlowIds: dataflowIds.slice(i, i + 50),
                  tagNames: [`From ${fromUserName}`]
                }),
                headers: { 'Content-Type': 'application/json' },
                method: 'PUT'
              });
            } catch {
              // Best-effort tagging; the ownership transfer already succeeded.
            }
          }
        }
      },
      [chunk, toUserId, fromUserName],
      tabId
    );

  const outcomes = await batchWithFallback(dataflowIds, {
    chunkSize: 100,
    profile: RETRY_SAFE,
    sendBatch: send,
    sendOne: (id) => send([id])
  });
  const result = summarizeOutcomes(outcomes);

  // Once ownership has moved, make sure the new owner can actually use each
  // dataflow by granting access to any input dataset they can't already reach.
  // Best-effort: a sharing failure must never flip a successful transfer to
  // failed, and we skip it entirely when the reassign itself failed.
  const transferredIds = outcomes.filter((outcome) => outcome.ok).map((outcome) => outcome.item);
  if (transferredIds.length > 0) {
    try {
      await shareDataflowInputsWithOwner(transferredIds, toUserId, tabId);
    } catch {
      // Best-effort; the ownership transfer already succeeded.
    }
  }

  return result;
}

/**
 * Update a DataFlow's details (name and description)
 * @param {string} dataflowId - The DataFlow ID
 * @param {Object} updates - Object containing name and/or description
 * @returns {Promise<Object>} - The updated DataFlow object
 */
export async function updateDataflowDetails(dataflowId, updates) {
  const result = await executeInPage(
    async (dataflowId, updates) => {
      // Build payload from updates - allow empty string for description (to clear it)
      const payload = {};
      if ('name' in updates && updates.name?.trim()) {
        payload.name = updates.name.trim();
      }
      if ('description' in updates) {
        payload.description = updates.description?.trim() ?? '';
      }

      // Update the DataFlow using PATCH
      const updateResponse = await fetch(`/api/dataprocessing/v1/dataflows/${dataflowId}/patch`, {
        body: JSON.stringify(payload),
        headers: {
          'Content-Type': 'application/json'
        },
        method: 'PUT'
      });

      if (!updateResponse.ok) {
        return { error: `HTTP ${updateResponse.status}`, ok: false };
      }

      return { ok: true };
    },
    [dataflowId, updates]
  );
  if (!result?.ok) throw new Error(result?.error || 'Failed to update dataflow details');
}
