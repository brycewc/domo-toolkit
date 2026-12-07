/**
 * Migrate downstream content (cards, datasets, dataflows) from one
 * dataset to another. Adapted from a standalone CLI tool — the recursive
 * dataset-view swap helpers are ported verbatim because they are the only
 * reliable way to handle joins, set operations, column references, and
 * formattedExpression rewrites in dataset-view definitions.
 */

import { batchWithFallback, isDefiniteClientError } from '@/utils/batchWithFallback';
import { indexColumnNames, resolveColumnName } from '@/utils/columnOrphans';
import { BEAST_MODE_UPDATE_CHUNK_SIZE, MIGRATION_WRITE_CONCURRENCY } from '@/utils/constants';
import { executeInPage } from '@/utils/executeInPage';
import { promisePool } from '@/utils/promisePool';
import { getResultFailure, RETRY_REJECTED, RETRY_SAFE, withRetry } from '@/utils/retry';

import { getCardAlerts, moveAlertToTarget, repointCardAlert } from './alerts';
import { getCardDefinition } from './cards';
import { beastModeIdsByName, repointConditionalFormatColumns } from './columnFields';
import {
  collectViewDroppableColumns,
  enumerateViewSourceIds,
  extractCardColumnRefs,
  extractDataflowColumnRefs,
  findOriginAliases,
  isDataModelDefinition,
  isSchemaView,
  makeItemKey
} from './columnReferences';
import {
  dropDatasetViewColumns,
  dropSchemaViewSourceColumns,
  hasEffectiveMapping,
  removeCardColumns,
  rewriteBeastModeColumns,
  rewriteCardBeastModeToColumn,
  rewriteCardColumns,
  rewriteDataflowColumns,
  rewriteDatasetViewColumns,
  rewriteSchemaViewColumns
} from './columnRewriter';
import { getDataflowDetail } from './dataflows';
import { createDatasetFunctions, getDatasetFunctions, getFunctionTemplate, updateDatasetFunctions } from './functions';
import { swapJupyterWorkspaceInput } from './jupyterWorkspaces';
import { swapAppColumns } from './proCodeApps';
import { findScriptColumnConflicts } from './scriptColumns';
import { extractDataflowSqlColumnRefs, getDataflowEngine, rewriteDataflowSqlColumns } from './sqlColumns';
import { getCurrentUserId } from './users';

// ===========================================================================
// DISCOVERY
// ===========================================================================

/**
 * Find the selected dataflows that already read the target dataset.
 *
 * Repointing one of these would list the target as an input twice, which Domo
 * rejects on save. Magic ETL dataflows can be repaired by merging the two input
 * tiles (see `collapseDuplicateDataflowInput`); SQL engines can't, because the
 * merge would have to rewrite every statement that names the dropped tile's
 * table.
 *
 * @param {Object} params
 * @param {string} params.originId
 * @param {string} params.targetId
 * @param {Array<{id: any, name?: string, databaseType?: string, inputDatasetIds?: string[]}>} params.selectedDataflows
 * @returns {Array<{canCollapse: boolean, engine: string, id: any, name: string}>}
 */
export function findDataflowInputConflicts({ originId, selectedDataflows, targetId }) {
  // Remap Columns drives the same swaps with origin === target, where every
  // dataflow trivially "already reads the target" and nothing is being repointed.
  if (!targetId || !originId || targetId === originId) return [];
  const conflicts = [];
  for (const df of selectedDataflows || []) {
    if (!(df?.inputDatasetIds || []).includes(targetId)) continue;
    const engine = getDataflowEngine({ databaseType: df.databaseType });
    conflicts.push({
      canCollapse: engine === 'magic',
      engine,
      id: df.id,
      name: df.name || String(df.id)
    });
  }
  return conflicts;
}

/**
 * Cards and drill views sourced from this dataset.
 *
 * `?drill=true` makes the dataset → cards endpoint return BOTH cards whose own
 * datasource is this dataset AND cards that touch it only through a drill, and
 * it nests each card's drills under a `drills[]` array (so no separate drill-
 * discovery call is needed). A parent (kpi) card is included only when its own
 * `datasourceId` matches; otherwise the card surfaced solely because a drill
 * under it uses the dataset, so we migrate that drill, not the parent. Drills
 * are filtered the same way: included only when their own `datasourceId` matches.
 *
 * Every card carries its `chartType` (used to gate the "drop column" choice to
 * `badge_table` cards). Drill cards additionally carry `isDrill: true`, the
 * drill's `urn` (the `dr:<drillId>:<rootId>` form), `parentId`, and `parentName`
 * (so the UI can label the parent even when it isn't migrating). Regular cards
 * have just `{chartType, id, name}`.
 *
 * @param {string} datasetId
 * @param {number|null} tabId
 * @returns {Promise<Array<{id: number, name: string, chartType: string|null, urn?: string, isDrill?: boolean, parentId?: number, parentName?: string}>>}
 */
export async function getDownstreamCards(datasetId, tabId = null, rawCards = null) {
  const cards = rawCards || (await getDownstreamCardsRaw(datasetId, tabId));
  const matchesDataset = (id) => id != null && String(id) === String(datasetId);
  const out = [];
  const seenDrills = new Set();
  for (const card of Array.isArray(cards) ? cards : []) {
    // Pro-code app cards (type 'domoapp') are repaired through the dedicated
    // apps path; their card definition / card PUT endpoints 405, so keep them
    // out of the cards group entirely.
    if (card?.type === 'domoapp') continue;
    const cardId = card.id || card.kpiId || (typeof card.urn === 'string' ? parseInt(card.urn.split(':').pop(), 10) : null);
    // Parent migrates only when it uses this dataset directly; otherwise it's
    // here purely as the container for a drill that does.
    if (matchesDataset(card.datasourceId) && Number.isFinite(cardId)) {
      out.push({
        chartType: card.chartType || null,
        id: cardId,
        name: card.title || card.name || `Card ${cardId}`,
        type: card.type || null
      });
    }
    for (const drill of Array.isArray(card.drills) ? card.drills : []) {
      if (!matchesDataset(drill?.datasourceId)) continue;
      const drillId = drill.id ?? (typeof drill.urn === 'string' ? parseInt(drill.urn.split(':')[1], 10) : null);
      if (!Number.isFinite(drillId) || seenDrills.has(drillId)) continue;
      seenDrills.add(drillId);
      out.push({
        chartType: drill.chartType || null,
        id: drillId,
        isDrill: true,
        name: drill.title || `Drill ${drillId}`,
        parentId: Number.isFinite(cardId) ? cardId : null,
        // The parent's name, carried so the UI can label it even when the
        // parent itself isn't migrating (it doesn't use this dataset) and so
        // isn't in the cards list to resolve the name from.
        parentName: card.title || card.name || (Number.isFinite(cardId) ? `Card ${cardId}` : null),
        urn: drill.urn
      });
    }
  }
  return out;
}

/**
 * Raw dataset → cards list (`?drill=true`), unparsed. Both the cards group
 * (`getDownstreamCards`) and the pro-code apps group (`getDownstreamApps`) read
 * from this; sharing one in-flight fetch keeps the endpoint from being hit twice.
 *
 * @param {string} datasetId
 * @param {number|null} tabId
 * @returns {Promise<any[]>}
 */
export async function getDownstreamCardsRaw(datasetId, tabId = null) {
  return executeInPage(
    async (datasetId) => {
      const response = await fetch(`/api/content/v1/datasources/${datasetId}/cards?drill=true`, {
        credentials: 'include'
      });
      if (!response.ok) {
        const error = new Error(`Failed to fetch cards for dataset ${datasetId}: HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      return (await response.json()) || [];
    },
    [datasetId],
    tabId
  );
}

/**
 * Fetch downstream cards, datasets, and dataflows that consume this dataset as
 * an input. Cards come from the dataset → cards endpoint. Downstream datasets
 * and dataflows come from the lineage API (downstream only).
 *
 * @param {string} datasetId
 * @param {number|null} tabId
 * @returns {Promise<{ cards: any[], dataflows: any[], datasets: any[] }>}
 */
export async function getDownstreamContent(datasetId, tabId = null) {
  const [cards, lineage] = await Promise.all([getDownstreamCards(datasetId, tabId), getDownstreamLineage(datasetId, tabId)]);
  return {
    cards,
    dataflows: lineage.dataflows,
    datasets: lineage.datasets
  };
}

/**
 * The ids of the derived datasets (views and fusions) that read this dataset
 * directly. One request, and unlike `getDownstreamLineage` it skips the name
 * hydration, so it stays cheap enough to run every time a target is picked.
 *
 * @param {string} datasetId
 * @param {number|null} tabId
 * @returns {Promise<string[]>}
 */
export async function getDownstreamDatasetIds(datasetId, tabId = null) {
  const ids = await executeInPage(
    async (datasetId) => {
      const url = `/api/data/v1/lineage/DATA_SOURCE/${datasetId}?traverseUp=false&maxDepth=1&requestEntities=DATA_SOURCE`;
      const response = await fetch(url, { credentials: 'include' });
      if (!response.ok) return [];
      const lineage = await response.json();
      const children = lineage[`DATA_SOURCE${datasetId}`]?.children || [];
      return [...new Set(children.filter((c) => c?.type === 'DATA_SOURCE').map((c) => String(c.id)))];
    },
    [datasetId],
    tabId
  );
  return Array.isArray(ids) ? ids : [];
}

/**
 * Walk the lineage graph downstream from this dataset. Returns separate
 * arrays for the derived datasets and dataflows that take this dataset as an
 * input. DataSet names aren't in the lineage payload, so we bulk-fetch their
 * metadata to label them.
 *
 * @param {string} datasetId
 * @param {number|null} tabId
 * @returns {Promise<{ datasets: Array<{id: string, name: string}>, dataflows: Array<{id: any, name: string}> }>}
 */
export async function getDownstreamLineage(datasetId, tabId = null) {
  const lineage = await executeInPage(
    async (datasetId) => {
      const url = `/api/data/v1/lineage/DATA_SOURCE/${datasetId}?traverseUp=false&maxDepth=4&requestEntities=DATA_SOURCE,DATAFLOW`;
      const response = await fetch(url, { credentials: 'include' });
      if (!response.ok) {
        const error = new Error(`Failed to fetch lineage: HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      const lineage = await response.json();

      // Direct downstream consumers only — children of the start node.
      const startKey = `DATA_SOURCE${datasetId}`;
      const startEntity = lineage[startKey];
      const directChildren = startEntity?.children || [];

      // Lineage children can repeat (a dataflow with multiple inputs from
      // this dataset shows up once per input). Track seen-keys so we don't
      // emit duplicate React rows.
      const seenDatasets = new Set();
      const seenDataflows = new Set();
      const datasetIds = [];
      const dataflows = [];
      for (const child of directChildren) {
        if (!child) continue;
        if (child.type === 'DATA_SOURCE') {
          const idStr = String(child.id);
          if (seenDatasets.has(idStr)) continue;
          seenDatasets.add(idStr);
          datasetIds.push(idStr);
        } else if (child.type === 'DATAFLOW') {
          if (seenDataflows.has(child.id)) continue;
          seenDataflows.add(child.id);
          // Lineage payload doesn't carry dataflow names — caller hydrates
          // these via getDataflowDetail after this returns.
          dataflows.push({ id: child.id });
        }
      }

      // Downstream DATA_SOURCE children of a dataset are always derived
      // datasets (views, data-fusions or data models) - a plain dataset can't sit
      // downstream of another. So there's nothing to filter; we only bulk-fetch to
      // pick up their names (the lineage payload carries ids/types but no names).
      // Data models reach dispatchDatasetSwap and are rejected there.
      let datasets = [];
      if (datasetIds.length > 0) {
        const bulkResponse = await fetch('/api/data/v3/datasources/bulk?includePrivate=true&part=core', {
          body: JSON.stringify(datasetIds),
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          method: 'POST'
        });
        if (bulkResponse.ok) {
          const bulk = await bulkResponse.json();
          datasets = (bulk.dataSources || []).map((ds) => ({ id: ds.id, name: ds.name || `DataSet ${ds.id}` }));
        } else {
          // Bulk failed — fall back to id-based labels; the user can still pick.
          datasets = datasetIds.map((id) => ({ id, name: `DataSet ${id}` }));
        }
      }

      return { dataflows, datasets };
    },
    [datasetId],
    tabId
  );

  // Hydrate dataflow names — the lineage endpoint returns IDs only.
  // Best-effort: a failed detail fetch falls back to the ID-based label
  // rather than blocking the whole migration picker.
  // Inputs and engine ride along for `findDataflowInputConflicts`: the column scan
  // that would otherwise supply them only runs on a schema mismatch, so it misses
  // every compatible-schema migration.
  const dataflowsWithNames = await Promise.all(
    lineage.dataflows.map(async (df) => {
      try {
        const detail = await getDataflowDetail(df.id, tabId);
        return {
          databaseType: detail?.databaseType,
          id: df.id,
          inputDatasetIds: (detail?.inputs || []).map((i) => i?.dataSourceId).filter(Boolean),
          name: detail?.name || `DataFlow ${df.id}`
        };
      } catch {
        return { databaseType: null, id: df.id, inputDatasetIds: [], name: `DataFlow ${df.id}` };
      }
    })
  );

  return { dataflows: dataflowsWithNames, datasets: lineage.datasets };
}

const DATASET_SEARCH_PAGE_SIZE = 50;

// ===========================================================================
// SCHEMA COMPATIBILITY
// ===========================================================================

/**
 * Compare two datasets' column schemas. Compatible iff every column in
 * `originId` exists in `targetId` with a matching type. Returns the
 * non-matching columns so the caller can warn the user before transferring.
 *
 * @param {string} originId
 * @param {string} targetId
 * @param {number|null} tabId
 * @returns {Promise<{compatible: boolean, missing: Array<{name: string, expectedType: string, actualType: string|null}>, originColumnNames: string[], targetColumnNames: string[]}>}
 */
export async function compareDatasetSchemas(originId, targetId, tabId = null) {
  return executeInPage(
    async (originId, targetId) => {
      const fetchSchema = async (id) => {
        const res = await fetch(`/api/data/v2/datasources/${id}/schemas/latest`, {
          credentials: 'include'
        });
        if (!res.ok) {
          const error = new Error(`HTTP ${res.status}`);
          error.status = res.status;
          throw error;
        }
        const data = await res.json();
        return data?.schema?.columns || [];
      };

      const [originCols, targetCols] = await Promise.all([fetchSchema(originId), fetchSchema(targetId)]);
      const targetByName = new Map(targetCols.map((c) => [c.name, c.type]));
      const missing = [];
      for (const col of originCols) {
        if (!targetByName.has(col.name)) {
          missing.push({ actualType: null, expectedType: col.type, name: col.name });
        } else if (targetByName.get(col.name) !== col.type) {
          missing.push({
            actualType: targetByName.get(col.name),
            expectedType: col.type,
            name: col.name
          });
        }
      }
      return {
        compatible: missing.length === 0,
        missing,
        originColumnNames: originCols.map((c) => c.name),
        targetColumnNames: targetCols.map((c) => c.name)
      };
    },
    [originId, targetId],
    tabId
  );
}

// ===========================================================================
// DATASET SEARCH (target picker)
// ===========================================================================

/**
 * Search Domo datasets via the universal search endpoint. Mirrors the shape
 * of `searchUsers` so a typeahead can plug it into the same render pattern.
 *
 * @param {string} text
 * @param {number|null} tabId
 * @param {number} offset
 * @returns {Promise<{datasets: Array<{id: string, name: string, owner?: string, dataProviderType?: string}>, totalCount: number|null}>}
 */
export async function searchDatasets(text, tabId = null, offset = 0) {
  return executeInPage(
    async (text, offset, limit) => {
      // Body shape matches the known-working pattern from getOwnedCards /
      // getOwnedDataflows in this codebase — `combineResults: false`,
      // `entityList`, `filters`. Anything beyond those fields (sort,
      // facetValuesToInclude, etc.) makes Domo reject the request, which
      // historically caused the typeahead dropdown to hang on each keystroke.
      const response = await fetch('/api/search/v1/query', {
        body: JSON.stringify({
          combineResults: false,
          count: limit,
          entityList: [['dataset']],
          filters: [],
          offset,
          query: text && text.length > 0 ? text : '*'
        }),
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        method: 'POST'
      });
      if (!response.ok) {
        const error = new Error(`Failed to search datasets: HTTP ${response.status}`);
        error.status = response.status;
        throw error;
      }
      const data = await response.json();
      const beans = data.searchObjects || [];
      const seen = new Set();
      const datasets = [];
      for (const b of beans) {
        const id = b.databaseId || b.entityId || b.id;
        if (id == null || seen.has(id)) continue;
        seen.add(id);
        datasets.push({
          dataProviderType: b.dataProviderType || b.displayType || null,
          id,
          name: b.title || b.name || b.displayName || `DataSet ${id}`,
          owner: b.ownerName || b.ownedByName || null
        });
      }
      const totalCount = typeof data.totalResultCount === 'number' ? data.totalResultCount : null;
      return { datasets, totalCount };
    },
    [text, offset, DATASET_SEARCH_PAGE_SIZE],
    tabId
  );
}

// ===========================================================================
// SWAP EXECUTORS
//
// Note: the dataset-view swap recurses through `selectBody` (handles `joins`
// and `setOperationList`), updates column `referenceDataSourceId` references,
// rewrites `formattedExpression` mapping strings, then does a final
// JSON-string sweep to catch any remaining occurrences of the old ID. All
// the recursive helpers are inlined inside `executeInPage` so they evaluate
// in the page's main world without depending on closures crossing the
// chrome.scripting bridge.
// ===========================================================================

/**
 * Swap a card's input dataset.
 *
 * Two paths:
 *   - **fast**: schemas are compatible AND no remap requested → uses the
 *     lightweight `/datasource/{id}?currentDsId=...` shortcut. Domo handles
 *     column matching server-side by name; safe only when the schemas line up.
 *   - **full**: schema mismatch was detected (`useFullPath`) OR an effective
 *     `columnMap` is provided → fetches the full card definition, applies
 *     column rewrites + dataset-id rewrite, and PUTs the whole thing back.
 *     `cachedDefinition` lets the caller reuse the definition already fetched
 *     during the column scan.
 *
 * @param {Object} params
 * @param {number} params.cardId
 * @param {string} params.originId
 * @param {string} params.targetId
 * @param {Record<string, string>} [params.beastModeIdRemap] - Origin → target Beast Mode legacyIds, for the card's own references.
 * @param {Record<string, string>} [params.beastModeNameByLegacyId] - Target Beast Mode legacyId → name, for conditional formats, which reference a Beast Mode by name.
 * @param {Record<string, string>} [params.beastModeNumericRemap] - Origin → target Beast Mode numeric ids, for nested DOMO_BEAST_MODE(id) references.
 * @param {{aggregation?: string|null, columnName: string, dropCardFormula?: boolean, originLegacyId: string, originNumericId?: string|number|null}} [params.beastModeToColumn] - Repoint one Beast Mode's references onto a physical column instead of another Beast Mode.
 * @param {Record<string, string|null>} [params.columnMap]
 * @param {Object} [params.cachedDefinition]
 * @param {string[]} [params.knownColumnNames] - Every column on the origin or target. A filter on a column outside it is stale and gets dropped.
 * @param {Record<string, string>} [params.targetColumnTypes] - Target column name → type. Supplies the schema's exact spellings, which the write is validated against.
 * @param {boolean} [params.useFullPath] - Force the full-PUT path even with no remap. Set when the schema check found mismatches; the lightweight endpoint can't reconcile mismatched column names server-side and would error.
 * @param {number|null} [params.tabId]
 * @returns {Promise<{success: boolean, error?: string}>}
 */
export async function swapCardInput({
  beastModeIdRemap,
  beastModeNameByLegacyId,
  beastModeNumericByLegacyId,
  beastModeNumericRemap,
  beastModeToColumn,
  cachedDefinition,
  cardBeastModeResolutions,
  cardId,
  columnMap,
  droppedColumns,
  knownColumnNames,
  originId,
  tabId = null,
  targetColumnTypes,
  targetId,
  urn,
  useFullPath = false
}) {
  // A non-empty Beast Mode remap forces the full-PUT path: the lightweight
  // shortcut can't repoint a card's references to its dataset's Beast Modes,
  // which now live on the target under new ids. `beastModeIdRemap` covers the
  // card's own references (legacyId); `beastModeNumericRemap` covers nested
  // `DOMO_BEAST_MODE(<id>)` refs embedded in card-level Beast Mode formulas;
  // `cardBeastModeResolutions` resolves card-level Beast Modes whose name
  // collides with a target dataset Beast Mode (rename, or use the target's);
  // `beastModeToColumn` retires one Beast Mode in favor of a physical column.
  const hasCardBeastModeResolutions = Array.isArray(cardBeastModeResolutions) && cardBeastModeResolutions.length > 0;
  const hasBeastModeRemap =
    (beastModeIdRemap && Object.keys(beastModeIdRemap).length > 0) ||
    (beastModeNumericRemap && Object.keys(beastModeNumericRemap).length > 0) ||
    Boolean(beastModeToColumn?.columnName) ||
    hasCardBeastModeResolutions;
  // Dropping columns also forces the full-PUT path: the lightweight shortcut
  // can't strip a column's references from the definition.
  const hasDroppedColumns = Array.isArray(droppedColumns) && droppedColumns.length > 0;
  // Drill cards (urn = `dr:<drillId>:<rootId>`) always go through the full-PUT
  // path: the lightweight `/datasource/{id}` shortcut is for plain kpi cards
  // and likely won't recognize the drill, and we need to preserve the drill's
  // `drillpath` array (parent linkage) on PUT.
  const isDrill = typeof urn === 'string' && urn.startsWith('dr:');
  if (!isDrill && !useFullPath && !hasEffectiveMapping(columnMap) && !hasBeastModeRemap && !hasDroppedColumns) {
    return swapCardInputFast(cardId, originId, targetId, tabId);
  }
  try {
    const fetchUrn = urn || cardId;
    const fetched =
      cachedDefinition || (await withRetry(() => getCardDefinition({ cardId: fetchUrn, tabId }), { profile: RETRY_SAFE }));
    // Every remap below works on legacyIds, so the names go out to ids here and come back after.
    const definition = withConditionalFormatColumns(fetched, beastModeIdsByName(fetched));
    let rewritten = hasEffectiveMapping(columnMap)
      ? rewriteCardColumns(definition, columnMap, beastModeNumericByLegacyId)
      : JSON.parse(JSON.stringify(definition));
    if (Array.isArray(rewritten.columns)) {
      for (const col of rewritten.columns) {
        if (col.sourceId === originId) col.sourceId = targetId;
      }
    }
    rewritten = JSON.parse(JSON.stringify(rewritten).replaceAll(originId, targetId));
    // The sweep above only catches rules that named the origin; one naming a
    // third dataset still fails Domo's check that the id matches the card.
    normalizeConditionalFormatDatasets(rewritten, targetId);
    // Repoint references to the origin dataset's Beast Modes onto the ones now
    // on the target. The card references Beast Modes by origin legacyId
    // (`calculation_<uuid>`), collision-safe for a string sweep (unlike short
    // numeric ids).
    if (beastModeIdRemap && Object.keys(beastModeIdRemap).length > 0) {
      let json = JSON.stringify(rewritten);
      for (const [from, to] of Object.entries(beastModeIdRemap)) {
        if (from && to && from !== to) json = json.replaceAll(from, to);
      }
      rewritten = JSON.parse(json);
    }
    // A card-level Beast Mode that nests dataset Beast Modes embeds those by
    // numeric id as `DOMO_BEAST_MODE(<id>)`. Repoint each onto its target id.
    // Targeted (not a blind sweep) since short numeric ids collide easily.
    if (beastModeNumericRemap && Object.keys(beastModeNumericRemap).length > 0) {
      const json = JSON.stringify(rewritten).replace(/DOMO_BEAST_MODE\(\s*(\d+)\s*\)/g, (match, id) =>
        beastModeNumericRemap[id] ? `DOMO_BEAST_MODE(${beastModeNumericRemap[id]})` : match
      );
      rewritten = JSON.parse(json);
    }
    // Resolve card-level Beast Modes whose name collides with a target dataset
    // Beast Mode (Domo rejects saving the card otherwise): either rename the
    // card-level Beast Mode, or repoint its references to the target's and drop
    // the card-level copy.
    if (hasCardBeastModeResolutions) {
      rewritten = applyCardBeastModeResolutions(rewritten, cardBeastModeResolutions);
    }
    // The calc id moves out of `formulaId` and back to `column`, and any card
    // formula nesting the Beast Mode reads the column directly instead.
    if (beastModeToColumn?.columnName) {
      rewritten = rewriteCardBeastModeToColumn(rewritten, beastModeToColumn);
    }
    // Drop columns the user chose to remove (offered only for badge_table
    // cards/drills): strip every reference so they disappear from the table.
    if (hasDroppedColumns) {
      rewritten = removeCardColumns(rewritten, droppedColumns);
    }
    const caseMap = buildCanonicalCaseMap(extractCardColumnRefs(rewritten), targetColumnTypes);
    if (hasEffectiveMapping(caseMap)) {
      rewritten = rewriteCardColumns(rewritten, caseMap);
    }
    matchLabelsToColumns(rewritten);
    const droppedFilters = dropUnsaveableCardFilters(rewritten, knownColumnNames);
    // Some chart types list every column in `main` even when unused; a `mapping`
    // key marks the ones the chart references. Other subscriptions are left
    // alone, since a big_number value column has no mapping.
    const mainSubscription = rewritten?.definition?.subscriptions?.main;
    if (Array.isArray(mainSubscription?.columns)) {
      mainSubscription.columns = mainSubscription.columns.filter(
        (col) => col && Object.prototype.hasOwnProperty.call(col, 'mapping')
      );
    }
    // Later entries win: a rename applied to the card, then the name on the target.
    const beastModeNames = new Map();
    for (const card of [fetched, rewritten]) {
      for (const [name, id] of beastModeIdsByName(card)) beastModeNames.set(id, name);
    }
    for (const [id, name] of Object.entries(beastModeNameByLegacyId || {})) beastModeNames.set(id, name);
    rewritten = withConditionalFormatColumns(rewritten, beastModeNames);
    const putResult = await putCardForMigration(cardId, rewritten, tabId, { isDrill, urn });
    return droppedFilters > 0 ? { ...putResult, droppedFilters } : putResult;
  } catch (err) {
    console.error('[swapCardInput] full-path failed:', err);
    return { error: err?.message || String(err), success: false };
  }
}

/**
 * Swap a dataflow's input dataset, optionally rewriting column references.
 *
 * Magic ETL column rewrites run via the structured `columnRewriter`; Redshift
 * and MySQL rewrite column refs inside their SQL (dialect-aware, scoped to the
 * origin alias). The dataset-id repoint is a JSON-string sweep on the UUID
 * (collision-safe). A version-history comment naming the swap is recorded on
 * the new dataflow version so the change is auditable in Domo.
 *
 * @param {Object} params
 * @param {any} params.dataflowId
 * @param {string} params.originId
 * @param {string} params.targetId
 * @param {Record<string, string|null>} [params.columnMap]
 * @param {Object} [params.cachedDefinition]
 * @param {string} [params.originName] - Origin dataset name, for the version comment.
 * @param {string} [params.targetName] - Target dataset name, for the version comment.
 * @param {number|null} [params.tabId]
 * @returns {Promise<{success: boolean, error?: string, mergedInput?: boolean, skipped?: boolean,
 *   skipReason?: string, unhandled?: Array<{actionId: any, field: string, index?: number}>}>}
 */
export async function swapDataflowInput({
  cachedDefinition,
  columnMap,
  dataflowId,
  originId,
  originName,
  tabId = null,
  targetId,
  targetName
}) {
  try {
    let definition = cachedDefinition;
    if (!definition) {
      definition = await fetchDataflowDefinitionInPage(dataflowId, tabId);
    }
    const engine = getDataflowEngine(definition);
    // Magic ETL merges the two input tiles below. A SQL engine can't: every
    // statement naming the dropped tile's table would have to be rewritten too.
    const alreadyReadsTarget = originId !== targetId && (definition?.inputs || []).some((i) => i?.dataSourceId === targetId);
    if (alreadyReadsTarget && engine !== 'magic') {
      return {
        skipped: true,
        skipReason: 'already reads the target dataset, and its SQL would have to be rewritten by hand',
        success: false
      };
    }
    // Magic ETL rewrites column refs in structured fields; Redshift/MySQL
    // rewrite them inside SQL, scoped to the origin alias. `unhandled` lists
    // SQL statements left verbatim (origin SELECT *, etc.) for manual review.
    let unhandled = [];
    let remappedColumnCount = 0;
    if (hasEffectiveMapping(columnMap)) {
      // Count before rewriting (the rewriters clone, so `definition` still has
      // origin's original column names here).
      remappedColumnCount = countRemappedColumns(definition, columnMap, originId, engine);
      if (engine === 'mysql' || engine === 'redshift') {
        const result = rewriteDataflowSqlColumns(definition, columnMap, originId);
        definition = result.definition;
        unhandled = result.unhandled;
      } else if (engine === 'magic') {
        // Python/R script tiles run freeform code whose column refs aren't
        // backticked and can't be safely auto-renamed; the structured rewriter
        // below leaves the script body alone. Flag any script tile that
        // references a remapped column for manual review (the input still
        // repoints; the user updates the script by hand).
        const remappedColumns = Object.entries(columnMap)
          .filter(([from, to]) => to != null && to !== from)
          .map(([from]) => from);
        unhandled = findScriptColumnConflicts(definition, remappedColumns).map((c) => ({
          actionId: c.actionId,
          field: 'statements'
        }));
        definition = rewriteDataflowColumns(definition, columnMap);
      }
      // Unknown non-Magic engines: repoint the input only. The column scan
      // already flagged them for manual review, and blindly running the
      // structured rewriter could corrupt an unfamiliar definition shape.
    }
    // Runs after the rewrite so the rewriters (and the remap count above) still
    // see both tiles, and before the version comment so it describes what saved.
    let mergedInput = false;
    if (alreadyReadsTarget) {
      const collapse = collapseDuplicateDataflowInput(definition, originId, targetId);
      if (!collapse.collapsed) {
        return {
          skipped: true,
          skipReason: "already reads the target dataset in a shape the input tiles can't be merged in",
          success: false
        };
      }
      definition = collapse.definition;
      mergedInput = true;
    }
    // Record a version-history comment on the new dataflow version so the
    // change is auditable in Domo. Set it even for a pure repoint (count 0).
    setDataflowVersionDescription(definition, originName, targetName, remappedColumnCount);
    const putResult = await putDataflowInPage(dataflowId, definition, originId, targetId, tabId);
    if (!putResult.success) return putResult;
    if (unhandled.length > 0) return { ...putResult, mergedInput, unhandled };
    return mergedInput ? { ...putResult, mergedInput } : putResult;
  } catch (err) {
    return { error: err?.message || String(err), success: false };
  }
}

/**
 * Swap a dataset view's input dataset, optionally rewriting column references
 * and removing the ones the user chose to drop.
 *
 * Drops run before the rename so the rewrite (and the PUT's palette and
 * projection rebuilds) only ever see the columns the view is keeping. Each
 * dropped origin column is resolved back to the view output columns it feeds,
 * and only when every one of its references is a plain projection: a column the
 * view also filters, joins, groups, or sorts on resolves to nothing and is left
 * in place, so a stale choice can't corrupt the view.
 *
 * Column rewrites run in the extension context first; then the page does the
 * dataset-id rewrite (recursive selectBody, column referenceDataSourceId,
 * formattedExpression mapping, final JSON sweep) before PUT.
 *
 * Schema views are written back as a schema: `/api/query/v1/fusions` refuses any
 * with a filter, grouping, or computed mapping.
 *
 * @param {Object} params
 * @param {string} params.viewId
 * @param {string} params.originId
 * @param {string} params.targetId
 * @param {Record<string, string|null>} [params.columnMap]
 * @param {string[]} [params.droppedColumns] - Origin column names to remove from the view entirely.
 * @param {Object} [params.cachedDefinition]
 * @param {number|null} [params.tabId]
 * @returns {Promise<{success: boolean, error?: string}>}
 */
export async function swapDatasetViewInput({
  cachedDefinition,
  columnMap,
  droppedColumns,
  originId,
  tabId = null,
  targetColumnTypes,
  targetId,
  viewId
}) {
  try {
    let definition = cachedDefinition;
    if (!definition) {
      definition = await fetchDatasetViewDefinitionInPage(viewId, tabId);
    }
    if (isSchemaView(definition)) {
      definition = dropSchemaViewSourceColumns(definition, droppedColumns, originId);
      definition = rewriteSchemaViewColumns(definition, columnMap, originId, targetColumnTypes);
      return await putSchemaViewInPage(viewId, definition, originId, targetId, tabId);
    }
    const outputsToDrop = resolveViewDropOutputs(definition, droppedColumns, originId);
    if (outputsToDrop.length > 0) {
      definition = dropDatasetViewColumns(definition, outputsToDrop);
    }
    if (hasEffectiveMapping(columnMap)) {
      definition = rewriteDatasetViewColumns(definition, columnMap, originId, targetColumnTypes);
    }
    return await putDatasetViewInPage(viewId, definition, originId, targetId, targetColumnTypes, tabId);
  } catch (err) {
    return { error: err?.message || String(err), success: false };
  }
}

/**
 * Merge a Magic ETL dataflow's origin input tile into the target input tile it
 * already has, so repointing doesn't list the target as an input twice.
 *
 * Tiles point at each other by bare action id, in more fields than a single
 * shape: `dependsOn`, a single-input tile's `input`, a join's `step1`/`step2`,
 * an output tile's `inputs`, and the canvas `colorSource`. Rather than enumerate
 * them, the redundant tiles are deleted and one id sweep repoints every
 * reference at the survivor (tile ids are UUIDs, so it can't hit a substring).
 *
 * Returns the definition untouched with `collapsed: false` whenever the shape
 * isn't unambiguous; the caller skips those rather than guess.
 *
 * @param {Object} definition - Hydrated dataflow definition.
 * @param {string} originId - DataSet being migrated away from.
 * @param {string} targetId - DataSet being migrated to.
 * @returns {{collapsed: boolean, definition: Object}}
 */
function collapseDuplicateDataflowInput(definition, originId, targetId) {
  if (!definition || typeof definition !== 'object') return { collapsed: false, definition };
  if (!originId || !targetId || originId === targetId) return { collapsed: false, definition };
  if (!Array.isArray(definition.actions)) return { collapsed: false, definition };

  const loadTiles = definition.actions.filter((a) => a?.type === 'LoadFromVault');
  const survivors = loadTiles.filter((a) => a.dataSourceId === targetId);
  const redundant = loadTiles.filter((a) => a.dataSourceId === originId);
  if (survivors.length !== 1 || redundant.length === 0) return { collapsed: false, definition };

  const survivorId = survivors[0].id;
  const removedIds = redundant.map((a) => a.id);
  if (!survivorId || removedIds.some((id) => !id)) return { collapsed: false, definition };
  const removed = new Set(removedIds);

  // A tile fed by both the origin and the target would come out reading the
  // survivor twice, which is not a join Magic ETL can express.
  for (const action of definition.actions) {
    const refs = Array.isArray(action?.dependsOn) ? action.dependsOn : [];
    const relinked = refs.map((ref) => (removed.has(ref) ? survivorId : ref));
    if (new Set(relinked).size !== new Set(refs).size) return { collapsed: false, definition };
  }

  const pruned = JSON.parse(JSON.stringify(definition));
  pruned.actions = pruned.actions.filter((a) => !removed.has(a?.id));
  pruneDataflowGuiElements(pruned.gui, removed);
  dropRedundantDataflowTrigger(pruned.triggerSettings, originId, targetId);

  let json = JSON.stringify(pruned);
  for (const removedId of removedIds) json = json.replaceAll(removedId, survivorId);
  const next = JSON.parse(json);

  const inputs = Array.isArray(next.inputs) ? next.inputs : [];
  const survivingInput = inputs.find((i) => i?.dataSourceId === targetId);
  if (survivingInput) {
    // Keep whichever schedule loads more: trigger on either dataset's update, and
    // take a full load if either side was taking one.
    for (const dropped of inputs.filter((i) => i?.dataSourceId === originId)) {
      if (dropped?.executeFlowWhenUpdated) survivingInput.executeFlowWhenUpdated = true;
      if (dropped?.onlyLoadNewVersions === false) survivingInput.onlyLoadNewVersions = false;
    }
  }
  next.inputs = inputs.filter((i) => i?.dataSourceId !== originId);
  if (typeof next.numInputs === 'number') next.numInputs = next.inputs.length;

  return { collapsed: true, definition: next };
}

/**
 * Drop the origin's "run when this dataset updates" trigger when the target
 * already has one, so the id sweep doesn't leave the same trigger listed twice.
 * A trigger on the origin alone is left for the sweep to repoint.
 */
function dropRedundantDataflowTrigger(triggerSettings, originId, targetId) {
  for (const trigger of triggerSettings?.triggers || []) {
    const events = trigger?.triggerEvents;
    if (!Array.isArray(events)) continue;
    if (!events.some((e) => e?.datasetId === targetId)) continue;
    trigger.triggerEvents = events.filter((e) => e?.datasetId !== originId);
  }
}

async function fetchDataflowDefinitionInPage(dataflowId, tabId) {
  return withRetry(
    () =>
      executeInPage(
        async (dataflowId) => {
          const response = await fetch(
            `/api/dataprocessing/v2/dataflows/${dataflowId}?hydrationState=VISUALIZATION&validationType=SAVE`,
            { credentials: 'include' }
          );
          if (!response.ok) {
            const error = new Error(`GET dataflow HTTP ${response.status}`);
            error.status = response.status;
            error.retryAfter = response.headers.get('Retry-After');
            throw error;
          }
          return response.json();
        },
        [dataflowId],
        tabId
      ),
    { profile: RETRY_SAFE }
  );
}

async function fetchDatasetViewDefinitionInPage(viewId, tabId) {
  return withRetry(
    () =>
      executeInPage(
        async (viewId) => {
          const response = await fetch(`/api/query/v1/datasources/${viewId}/schema/indexed`, {
            credentials: 'include'
          });
          if (!response.ok) {
            const error = new Error(`GET view schema HTTP ${response.status}`);
            error.status = response.status;
            error.retryAfter = response.headers.get('Retry-After');
            throw error;
          }
          return response.json();
        },
        [viewId],
        tabId
      ),
    { profile: RETRY_SAFE }
  );
}

/** Drop deleted tiles from the canvas, which lists them by action id. */
function pruneDataflowGuiElements(gui, removedIds) {
  if (!gui || typeof gui !== 'object') return;
  const keep = (list) => (Array.isArray(list) ? list.filter((el) => !removedIds.has(el?.id)) : list);
  gui.elements = keep(gui.elements);
  if (Array.isArray(gui.disabledActions)) {
    gui.disabledActions = gui.disabledActions.filter((id) => !removedIds.has(id));
  }
  if (gui.canvases && typeof gui.canvases === 'object') {
    for (const canvas of Object.values(gui.canvases)) {
      if (canvas && typeof canvas === 'object') canvas.elements = keep(canvas.elements);
    }
  }
}

/**
 * Migration-aware card PUT — bypasses `updateCardDefinition` so we can route
 * dataset-persisted beast modes to `formulas.dsUpdated` instead of force-
 * converting them to card-level.
 *
 * Why not reuse `updateCardDefinition`? It always sets
 * `formulas.dsUpdated = []`, so any persisted formula (e.g. `SUM(\`col\`)`
 * shared across many cards) gets dropped from the body — the card update
 * then references a missing formula and Domo 400s, OR Domo auto-migrates
 * the original (with the OLD column refs!) creating a duplicate. Routing
 * persisted formulas to `dsUpdated` preserves their persistence on the
 * target dataset and supplies our rewritten formula text so the auto-
 * migration doesn't run with stale refs.
 *
 * Other preprocessing mirrors `updateCardDefinition` exactly: strips
 * id/urn/columns/drillpath/embedded/dataSourceWrite, derives
 * dataProvider.dataSourceId from columns[0].sourceId, transforms
 * conditionalFormats from array to {card, datasource}.
 */

async function putCardForMigration(cardId, definition, tabId, { isDrill = false, urn = null } = {}) {
  const datasetId = definition?.columns?.[0]?.sourceId;
  // Each entry in the card's own field catalog carries the dataset it comes from,
  // which is the only place the payload says where a formula is persisted. Read
  // before the catalog is stripped below.
  const formulaSourceById = new Map((definition?.columns || []).filter((c) => c?.id).map((c) => [c.id, c.sourceId]));

  // Strip internal-only fields the v3 PUT endpoint doesn't accept.
  delete definition.id;
  delete definition.urn;
  delete definition.columns;
  // For drill cards, `drillpath` is a `[parentId]` array that must be
  // preserved — it's how Domo links a drill back to its root parent. For
  // regular kpi cards, `drillpath` is empty in the v3 response and the
  // standard updateCardDefinition strips it; we follow suit there.
  if (!isDrill) delete definition.drillpath;
  delete definition.embedded;
  delete definition.dataSourceWrite;

  definition.dataProvider = { dataSourceId: datasetId || null };
  definition.variables = true;

  const allFormulas = Array.isArray(definition?.definition?.formulas) ? definition.definition.formulas : [];
  // Formulas the card references that its own dataset can't supply travel with
  // the card rather than being left out as dataset-persisted ones are.
  const orphanedFormulaIds = collectOrphanedFormulaIds(allFormulas, definition.definition, formulaSourceById, datasetId);
  // Only card-level Beast Modes ride with the card. DataSet-persisted ones
  // migrate as their own Beast Mode type, created on the target with their
  // column refs already rewritten; the card just references them by id, which
  // the Beast Mode id remap repoints during the card swap. Sending them in
  // dsUpdated would re-write the same Beast Mode once per card that uses it and
  // risk Domo auto-migrating stale refs, so dsUpdated/dsDeleted stay empty.
  definition.definition.formulas = {
    card: allFormulas
      .filter((f) => f && (f.persistedOnDataSource === false || orphanedFormulaIds.has(f.id)))
      .map((f) => (f.persistedOnDataSource === false ? f : { ...f, persistedOnDataSource: false })),
    dsDeleted: [],
    dsUpdated: []
  };
  definition.definition.annotations = { deleted: [], modified: [], new: [] };

  if (Array.isArray(definition.definition.conditionalFormats)) {
    const cardFormats = [];
    const datasourceFormats = [];
    for (const fmt of definition.definition.conditionalFormats) {
      if (fmt?.dataSourceId) datasourceFormats.push(fmt);
      else cardFormats.push(fmt);
    }
    definition.definition.conditionalFormats = {
      card: cardFormats,
      datasource: datasourceFormats
    };
  }

  // For drill cards the URL must use the full `dr:<drillId>:<rootId>` URN —
  // PUTing to the bare numeric id returns "Unable to find card id in urn".
  const pathSegment = isDrill && urn ? urn : String(cardId);

  return withRetry(
    () =>
      executeInPage(
        async (pathSegment, definition) => {
          try {
            const response = await fetch(`/api/content/v3/cards/kpi/${pathSegment}`, {
              body: JSON.stringify(definition),
              credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              method: 'PUT'
            });
            if (!response.ok) {
              let bodyText = '';
              try {
                bodyText = await response.text();
              } catch {
                // body unreadable — fall through with empty
              }
              return {
                error: `PUT card HTTP ${response.status}: ${bodyText}`.trim(),
                retryAfter: response.headers.get('Retry-After'),
                status: response.status,
                success: false
              };
            }
            return { success: true };
          } catch (err) {
            return { error: err?.message || String(err), name: err?.name, success: false };
          }
        },
        [pathSegment, definition],
        tabId
      ),
    { getFailure: getResultFailure, profile: RETRY_SAFE }
  );
}

async function putDataflowInPage(dataflowId, definition, originId, targetId, tabId) {
  return withRetry(
    () =>
      executeInPage(
        async (dataflowId, definition, originId, targetId) => {
          try {
            const updated = JSON.parse(JSON.stringify(definition).replaceAll(originId, targetId));
            const putResponse = await fetch(`/api/dataprocessing/v1/dataflows/${dataflowId}`, {
              body: JSON.stringify(updated),
              credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              method: 'PUT'
            });
            if (!putResponse.ok) {
              const text = await putResponse.text().catch(() => '');
              // Backstop for a duplicate input the pre-flight check missed (a detail
              // fetch that failed, or an input added in Domo since discovery).
              if (text.includes('same input data set twice')) {
                return {
                  error:
                    'This dataflow already reads the target dataset, so repointing it would list that dataset as an input twice.',
                  success: false
                };
              }
              return {
                error: `PUT dataflow HTTP ${putResponse.status}: ${text}`.trim(),
                retryAfter: putResponse.headers.get('Retry-After'),
                status: putResponse.status,
                success: false
              };
            }
            return { success: true };
          } catch (err) {
            return { error: err?.message || String(err), name: err?.name, success: false };
          }
        },
        [dataflowId, definition, originId, targetId],
        tabId
      ),
    { getFailure: getResultFailure, profile: RETRY_REJECTED }
  );
}

async function putDatasetViewInPage(viewId, viewDefinition, originId, targetId, targetColumnTypes, tabId) {
  return withRetry(
    () =>
      executeInPage(
        async (viewId, viewDefinition, originId, targetId, targetColumnTypes) => {
          try {
            const cleanId = (id) => (!id ? id : id.replace(/`/g, ''));
            const quoteId = (id) => `\`${cleanId(id)}\``;

            const swapDatasetRecursive = (node, oldId, newId) => {
              if (!node) return;
              const oldClean = cleanId(oldId);
              const newQuoted = quoteId(newId);
              if (node.fromItem && node.fromItem.name) {
                if (cleanId(node.fromItem.name) === oldClean) node.fromItem.name = newQuoted;
              }
              if (node.joins && Array.isArray(node.joins)) {
                node.joins.forEach((join) => {
                  if (join?.rightItem?.name && cleanId(join.rightItem.name) === oldClean) {
                    join.rightItem.name = newQuoted;
                  }
                });
              }
              if (node.setOperationList && Array.isArray(node.setOperationList)) {
                node.setOperationList.forEach((operation) => {
                  if (operation?.selectBody) {
                    swapDatasetRecursive(operation.selectBody, oldId, newId);
                  }
                });
              }
            };

            const updateColumnReferences = (schema, oldId, newId) => {
              if (!schema?.tables) return;
              schema.tables.forEach((table) => {
                if (!table.columns) return;
                table.columns.forEach((col) => {
                  if (col.referenceDataSourceId === oldId) col.referenceDataSourceId = newId;
                });
              });
            };

            const updateMappingExpressions = (viewTemplate, oldId, newId) => {
              if (!viewTemplate?.fromItemInfo) return;
              const oldStr = cleanId(oldId);
              const newStr = cleanId(newId);
              const replaceId = (value) => (typeof value !== 'string' ? value : value.replaceAll(oldStr, newStr));
              Object.values(viewTemplate.fromItemInfo).forEach((section) => {
                if (!section?.columnInfo) return;
                Object.values(section.columnInfo).forEach((col) => {
                  if (col.formattedExpression) col.formattedExpression = replaceId(col.formattedExpression);
                });
              });
            };

            // The id sweep repoints the input but leaves the available-column palette
            // (fromItemInfo.columnInfo) listing the ORIGIN's columns under the target's
            // id, so it shows columns the target doesn't have and omits ones it does.
            // Rebuild the target-input passthrough entries from the target's real
            // schema: drop every entry that is a bare `targetId`.`col` ref and re-add
            // one per target column. Computed expressions and other inputs' refs (e.g.
            // a join's base alias) aren't bare target refs, so they're left untouched.
            // Skipped when the target schema isn't known (compatible-schema migrations
            // don't fetch it, and their swept palette has no dangling columns anyway).
            const regenerateTargetPalette = (viewTemplate, newId, columnTypes) => {
              if (!viewTemplate?.fromItemInfo || !columnTypes || Object.keys(columnTypes).length === 0) return;
              const idClean = cleanId(newId);
              const escaped = idClean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              const bareTargetRef = new RegExp('^`' + escaped + '`\\.`[^`]+`$');
              Object.values(viewTemplate.fromItemInfo).forEach((section) => {
                if (!section?.columnInfo) return;
                const kept = {};
                for (const [key, entry] of Object.entries(section.columnInfo)) {
                  const fe = entry?.formattedExpression;
                  if (typeof fe === 'string' && bareTargetRef.test(fe)) continue; // drop stale target passthrough
                  kept[key] = entry;
                }
                const usedKeys = new Set(Object.keys(kept));
                const rebuilt = { ...kept };
                for (const [colName, type] of Object.entries(columnTypes)) {
                  let key = colName;
                  let n = 1;
                  while (usedKeys.has(key)) key = `${colName} ${n++}`;
                  usedKeys.add(key);
                  rebuilt[key] = { aggregated: false, formattedExpression: `\`${idClean}\`.\`${colName}\``, type };
                }
                section.columnInfo = rebuilt;
              });
            };

            // Make a multi-input (UNION/JOIN) view's projection step round-trippable.
            // A view with a calculated column compiles into a logical projection step
            // (`viewTemplate.fromItemInfo.<step>`, where <step> is the synthetic table
            // the outer SELECT reads from, e.g. `mapping`). In the `/schema/indexed`
            // form that step is internally inconsistent as a SAVE payload: it declares
            // palette columns as refs to raw union-INPUT datasets (which live inside the
            // sub-select and aren't reachable at the projection level), omits pure
            // passthrough columns, and is keyed/expressed without table context so the
            // column rewriter mis-remaps it on a schema change. Saving it yields an
            // unqueryable view ("Invalid alias: `mapping`" / "Invalid column(s)
            // referenced"). Rebuild the step instead from `schema.select` — the
            // top-level resolved query, the one representation that carries table
            // context and is therefore remapped correctly by the rewriter + id sweep
            // above. Each output column maps to its real source ref (`base`/joined
            // table), and calculated columns are reconstructed from their expression
            // tree with source column refs resolved back to sibling output names. A
            // no-op for views without this projection shape (single-input views, etc.).
            const exprToString = (node, srcToOut) => {
              if (!node || typeof node !== 'object') return null;
              const ops = { ADDITION: '+', DIVISION: '/', MODULO: '%', MULTIPLICATION: '*', SUBTRACTION: '-' };
              switch (node['@type']) {
                case 'CAST':
                  return exprToString(node.leftExpression, srcToOut);
                case 'COLUMN': {
                  const t = cleanId(node.table?.name);
                  const c = cleanId(node.columnName);
                  const out = srcToOut[`${t}\u0000${c}`];
                  return out != null ? `\`${out}\`` : `\`${t}\`.\`${c}\``;
                }
                case 'DOUBLE_VALUE':
                case 'LONG_VALUE':
                  return String(node.value);
                case 'FUNCTION': {
                  const args = (node.parameters?.expressions || node.arguments || []).map((a) => exprToString(a, srcToOut));
                  if (args.some((a) => a == null)) return null;
                  return `${node.name}(${args.join(', ')})`;
                }
                case 'PARENTHESIS': {
                  const inner = exprToString(node.expression, srcToOut);
                  return inner == null ? null : `(${inner})`;
                }
                case 'STRING_VALUE':
                  return typeof node.value === 'string' ? node.value : `'${node.value}'`;
                default: {
                  if (ops[node['@type']] && node.leftExpression && node.rightExpression) {
                    const l = exprToString(node.leftExpression, srcToOut);
                    const r = exprToString(node.rightExpression, srcToOut);
                    return l == null || r == null ? null : `${l} ${ops[node['@type']]} ${r}`;
                  }
                  return null;
                }
              }
            };
            const rebuildProjectionFromTopSelect = (schema) => {
              const topItems = schema?.select?.selectBody?.selectItems;
              const viewTemplate = schema?.viewTemplate;
              if (!Array.isArray(topItems) || topItems.length === 0 || !viewTemplate?.fromItemInfo) return;
              // The projection step = the table the inner (viewTemplate) SELECT reads from.
              const stepName = cleanId(viewTemplate.select?.selectBody?.selectItems?.[0]?.expression?.table?.name);
              if (!stepName || !viewTemplate.fromItemInfo[stepName]?.columnInfo) return;
              const colType = {};
              for (const c of schema.tables?.[0]?.columns || []) colType[cleanId(c.name)] = c.type;
              // Map each source column ref -> the output name that selects it (for calcs).
              // The NUL separator must stay an escape: a literal NUL byte anywhere in an
              // injected function's source makes chrome.scripting.executeScript fail
              // silently, returning a null result with no error.
              const srcToOut = {};
              for (const it of topItems) {
                const e = it.expression;
                if (e?.['@type'] === 'COLUMN')
                  srcToOut[`${cleanId(e.table?.name)}\u0000${cleanId(e.columnName)}`] = cleanId(it.alias?.name);
              }
              const rebuilt = {};
              for (const it of topItems) {
                const name = cleanId(it.alias?.name);
                const e = it.expression;
                if (!name || !e) return; // unexpected shape — leave the view untouched
                if (e['@type'] === 'COLUMN') {
                  rebuilt[name] = {
                    aggregated: false,
                    formattedExpression: `\`${cleanId(e.table?.name)}\`.\`${cleanId(e.columnName)}\``,
                    type: colType[name] || 'STRING'
                  };
                } else {
                  const fe = exprToString(e, srcToOut);
                  if (fe == null) return; // can't safely reconstruct a calc — abort the rebuild
                  rebuilt[name] = { aggregated: false, formattedExpression: fe, type: colType[name] || 'STRING' };
                }
              }
              viewTemplate.fromItemInfo[stepName] = { columnInfo: rebuilt };
              // The `calculated` step (if present) just re-projects the calc columns off
              // the projection step; rebuild it to match the calc columns we kept.
              if (viewTemplate.fromItemInfo.calculated) {
                const calc = {};
                for (const it of topItems) {
                  if (it.expression?.['@type'] !== 'COLUMN') {
                    const name = cleanId(it.alias?.name);
                    calc[name] = {
                      aggregated: false,
                      formattedExpression: `\`${stepName}\`.\`${name}\``,
                      type: colType[name] || 'STRING'
                    };
                  }
                }
                viewTemplate.fromItemInfo.calculated = { columnInfo: calc };
              }
            };

            const payload = JSON.parse(JSON.stringify(viewDefinition));
            swapDatasetRecursive(payload.viewTemplate?.select?.selectBody, originId, targetId);
            updateColumnReferences(payload, originId, targetId);
            updateMappingExpressions(payload.viewTemplate, originId, targetId);
            const cleaned = JSON.parse(JSON.stringify(payload).replaceAll(originId, targetId));
            // Run after the id sweep so the palette is rebuilt against the target id.
            // Non-fatal: a failure here must not block the (already-correct) migration.
            try {
              regenerateTargetPalette(cleaned.viewTemplate, targetId, targetColumnTypes);
            } catch (paletteErr) {
              console.warn('[migrate] view palette regeneration skipped:', paletteErr);
            }
            // Rebuild the projection step so multi-input + calc views round-trip (see
            // above). Runs last so it reads the fully-remapped top-level select.
            try {
              rebuildProjectionFromTopSelect(cleaned);
            } catch (projErr) {
              console.warn('[migrate] view projection rebuild skipped:', projErr);
            }
            const updatedPayload = {
              dataProviderType: null,
              dataSourceName: payload.name,
              schema: cleaned,
              trigger: {}
            };

            const putResponse = await fetch(`/api/query/v1/views/${viewId}`, {
              body: JSON.stringify(updatedPayload),
              credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              method: 'PUT'
            });
            if (!putResponse.ok) {
              const text = await putResponse.text().catch(() => '');
              return {
                error: `PUT view HTTP ${putResponse.status}: ${text}`.trim(),
                retryAfter: putResponse.headers.get('Retry-After'),
                status: putResponse.status,
                success: false
              };
            }
            return { success: true };
          } catch (err) {
            return { error: err?.message || String(err), name: err?.name, success: false };
          }
        },
        [viewId, viewDefinition, originId, targetId, targetColumnTypes],
        tabId
      ),
    { getFailure: getResultFailure, profile: RETRY_SAFE }
  );
}

// `name` here is the schema's ("defaultView"), not the dataset's, so no
// `dataSourceName` is sent; the server only renames when one is.
async function putSchemaViewInPage(viewId, viewDefinition, originId, targetId, tabId) {
  return withRetry(
    () =>
      executeInPage(
        async (viewId, viewDefinition, originId, targetId) => {
          try {
            const schema = JSON.parse(JSON.stringify(viewDefinition).replaceAll(originId, targetId));
            const putResponse = await fetch(`/api/query/v1/views/${viewId}`, {
              body: JSON.stringify({ schema }),
              credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              method: 'PUT'
            });
            if (!putResponse.ok) {
              const text = await putResponse.text().catch(() => '');
              return {
                error: `PUT view HTTP ${putResponse.status}: ${text}`.trim(),
                retryAfter: putResponse.headers.get('Retry-After'),
                status: putResponse.status,
                success: false
              };
            }
            return { success: true };
          } catch (err) {
            return { error: err?.message || String(err), name: err?.name, success: false };
          }
        },
        [viewId, viewDefinition, originId, targetId],
        tabId
      ),
    { getFailure: getResultFailure, profile: RETRY_SAFE }
  );
}

async function swapCardInputFast(cardId, originId, targetId, tabId) {
  return withRetry(
    () =>
      executeInPage(
        async (cardId, originId, targetId) => {
          try {
            const response = await fetch(`/api/content/v1/cards/${cardId}/datasource/${targetId}?currentDsId=${originId}`, {
              body: '{}',
              credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              method: 'PUT'
            });
            if (!response.ok) {
              const text = await response.text().catch(() => '');
              return {
                error: `HTTP ${response.status}: ${text}`.trim(),
                retryAfter: response.headers.get('Retry-After'),
                status: response.status,
                success: false
              };
            }
            return { success: true };
          } catch (err) {
            return { error: err?.message || String(err), name: err?.name, success: false };
          }
        },
        [cardId, originId, targetId],
        tabId
      ),
    { getFailure: getResultFailure, profile: RETRY_REJECTED }
  );
}

// ===========================================================================
// ORCHESTRATOR
// ===========================================================================

/**
 * Type registry for the migration view, in render order. Display labels are
 * derived from the object type model (see `typeGroupLabel` in the view), not
 * stored here, so they stay correct (e.g. "DataFlow"/"DataSet" casing).
 *
 * `onDemand` marks a type the view only searches when asked, because finding it
 * means listing every object of that type in the instance and filtering here.
 */
// A Text card names its datasets in its markup, so Domo's own move repoints it
// server-side instead, with its column references left as they are.
// Outlasts the alerts service's two nested 30-second caches of a card's dataset.
const CARD_ALERT_RETRY_DELAY_MS = 65000;

const DEFINITION_CARD_TYPES = new Set(['drill_view', 'kpi']);

export const MIGRATE_TYPES = [
  { key: 'beastModes' },
  { key: 'cards' },
  { key: 'dataflows' },
  { key: 'datasets' },
  { key: 'apps' },
  { key: 'alerts' },
  { key: 'jupyterWorkspaces', onDemand: true }
];

export function describeSwapFailure(resp, fallback = 'Failed without reporting a reason.') {
  if (resp == null) return 'No result came back from the Domo page, so the change may not have been applied.';
  return resp.error || fallback;
}

/**
 * Migrate every selected item from `originId` to `targetId`. Calls
 * `onProgress` per type with `{typeKey, status, count, result}` so the
 * view can drive its DataList rows the same way OwnershipView does.
 *
 * Beast Modes migrate FIRST: cards reference their dataset's Beast Modes by id,
 * so the Beast Modes must exist on the target (with their new ids known) before
 * the cards swap repoints those references.
 *
 * @param {Object} params
 * @param {string} params.originId
 * @param {string} [params.originName] - Origin dataset name, for the dataflow version-history comment.
 * @param {string} params.targetId
 * @param {string} [params.targetName] - Target dataset name, for the dataflow version-history comment.
 * @param {{ beastModes?: Array<{id: any, name?: string, legacyId?: string}>, cards: Array<{id: any, name?: string}>, datasets: Array<{id: string, name?: string}>, dataflows: Array<{id: any, name?: string}>, jupyterWorkspaces?: Array<{id: string, name?: string}> }} params.selectedItems
 * @param {Record<string, {disposition: 'create'|'rename'|'keep'|'overwrite', newName?: string}>} [params.beastModeChoices] - Per origin Beast Mode id, the conflict resolution chosen on the target.
 * @param {Array<{id: any, name: string, legacyId?: string}>} [params.originBeastModes] - Every Beast Mode saved to the origin dataset, selected or not, so a nested reference to one that isn't migrating is told apart from a reference to a Variable or another dataset's Beast Mode.
 * @param {Array<{id: any, name: string, legacyId?: string}>} [params.targetBeastModes] - The target dataset's existing Beast Modes (for keep/overwrite).
 * @param {Record<string, string|null>} [params.columnMap] - Origin → target column-name map. Null targets and no-op entries are skipped.
 * @param {string[]} [params.droppedColumns] - Origin column names to remove entirely (the "drop column" choice): pruned from card definitions, from an alert's primary-key / metadata / filter column references, and from the output of any dataset view that only selects them.
 * @param {Map<string, { definition: Object }>} [params.definitionsByItemKey] - Cached content definitions from the column-reference scan, keyed by `${typeKey}:${itemId}`. Reused so we don't re-fetch.
 * @param {Function} [params.onProgress]
 * @param {string[]} [params.originColumnNames] - With `targetColumnNames`, lets a card drop filters on a column neither dataset has.
 * @param {string[]} [params.targetColumnNames]
 * @param {number|null} [params.tabId]
 * @returns {Promise<Map<string, {attempted: Array, count: number, errors: Array, failed: number, manualReview: Array<{id: any, name: string}>, succeeded: number}>>}
 */
export async function migrateAllDownstreamContent({
  beastModeChoices,
  cardBeastModeResolutions,
  columnMap,
  definitionsByItemKey,
  droppedColumns,
  onProgress,
  originBeastModes,
  originColumnNames,
  originId,
  originName,
  pdpMap,
  selectedItems,
  tabId,
  targetBeastModes,
  targetColumnNames,
  targetColumnTypes,
  targetId,
  targetName,
  useFullPath = false
}) {
  const results = new Map();
  const knownColumnNames =
    originColumnNames?.length && targetColumnNames?.length ? [...originColumnNames, ...targetColumnNames] : [];

  // Map each target Beast Mode's legacyId to its numeric template id. A column
  // remapped onto a target Beast Mode is referenced by legacyId in list/summary
  // fields, but a card-level formula must reference it as DOMO_BEAST_MODE(<numeric
  // id>), so the card rewriter needs the numeric id to convert those refs.
  const beastModeNumericByLegacyId = {};
  let beastModeNameByLegacyId = {};
  for (const bm of targetBeastModes || []) {
    if (bm?.legacyId && bm?.id != null) beastModeNumericByLegacyId[bm.legacyId] = String(bm.id);
    if (bm?.legacyId && bm?.name) beastModeNameByLegacyId[bm.legacyId] = bm.name;
  }

  // Phase 1: Beast Modes. Produces the origin → target id remap the card swap
  // consumes; nothing else depends on it, so it must complete before phase 2.
  const beastModeItems = selectedItems?.beastModes || [];
  let beastModeIdRemap = {};
  let beastModeNumericRemap = {};
  const beastModeAttempted = beastModeItems.map((i) => ({ id: i.id, name: i.name || String(i.id) }));
  if (beastModeItems.length === 0) {
    // Nothing selected for this type: record an empty result for the returned map
    // but emit no progress. Reporting it would seed the UI's progress tally with a
    // type the user isn't migrating, inflating the "done/total" count (e.g. 5/6
    // while moving a single alert).
    const result = { attempted: [], count: 0, errors: [], failed: 0, succeeded: 0 };
    results.set('beastModes', result);
  } else {
    onProgress?.({ count: beastModeItems.length, status: 'transferring', typeKey: 'beastModes' });
    const bm = await migrateBeastModes({
      beastModeChoices,
      columnMap,
      definitionsByItemKey,
      originBeastModes,
      originId,
      selectedBeastModes: beastModeItems,
      tabId,
      targetBeastModes,
      targetId
    });
    beastModeIdRemap = bm.idRemap;
    beastModeNameByLegacyId = { ...beastModeNameByLegacyId, ...bm.nameByLegacyId };
    beastModeNumericRemap = bm.numericRemap;
    const result = {
      attempted: beastModeAttempted,
      count: beastModeItems.length,
      errors: bm.errors,
      failed: bm.errors.length,
      succeeded: bm.succeeded
    };
    results.set('beastModes', result);
    onProgress?.({ count: beastModeItems.length, result, status: 'done', typeKey: 'beastModes' });
  }

  // Phase 2: cards / datasets / dataflows. Cards consume both Beast Mode remaps.
  // Every item of every type shares one pool, so the write cap holds however many types are selected.
  const swapOptions = {
    beastModeIdRemap,
    beastModeNameByLegacyId,
    beastModeNumericByLegacyId,
    beastModeNumericRemap,
    cardBeastModeResolutions,
    columnMap,
    droppedColumns,
    knownColumnNames,
    originId,
    originName,
    pdpMap,
    tabId,
    targetColumnTypes,
    targetId,
    targetName,
    useFullPath
  };
  const typeRuns = [];
  for (const type of MIGRATE_TYPES.filter((type) => type.key !== 'beastModes')) {
    const items = selectedItems?.[type.key] || [];
    if (items.length === 0) {
      // Nothing selected for this type: record an empty result but emit no
      // progress, so the UI's progress tally counts only types actually being
      // migrated (see the beastModes branch above).
      results.set(type.key, {
        attempted: [],
        count: 0,
        droppedFilters: [],
        errors: [],
        failed: 0,
        manualReview: [],
        mergedInputs: [],
        skipped: [],
        succeeded: 0
      });
      continue;
    }
    onProgress?.({ count: items.length, status: 'transferring', typeKey: type.key });
    typeRuns.push({ items, remaining: items.length, responses: new Array(items.length), typeKey: type.key });
  }

  const cardRun = typeRuns.find((run) => run.typeKey === 'cards');
  const cardAlerts = cardRun
    ? await getCardAlerts(
        cardRun.items.map((i) => i.id),
        tabId
      ).catch((err) => new Error(err?.message || String(err)))
    : null;

  const finishType = async ({ items, responses, typeKey }) => {
    const droppedFilters = [];
    const errors = [];
    const manualReview = [];
    const mergedInputs = [];
    const skipped = [];
    const swappedCards = [];
    let succeeded = 0;
    items.forEach((item, index) => {
      const resp = responses[index];
      if (resp?.skipped) {
        // Deliberately not written, so this is not a failure. The user was
        // warned before migrating and has to repoint it in Domo.
        skipped.push({
          id: item.id,
          name: item.name || String(item.id),
          reason: resp.skipReason || 'could not be repointed safely'
        });
      } else if (resp?.success) {
        succeeded++;
        if (typeKey === 'cards') swappedCards.push(item);
        // SQL dataflow statements we couldn't safely rewrite (origin SELECT *,
        // etc.). The input still repointed; the user must fix these by hand.
        if (Array.isArray(resp.unhandled) && resp.unhandled.length > 0) {
          manualReview.push({ id: item.id, name: item.name || String(item.id) });
        }
        if (resp.mergedInput) {
          mergedInputs.push({ id: item.id, name: item.name || String(item.id) });
        }
        if (resp.droppedFilters > 0) {
          droppedFilters.push({ count: resp.droppedFilters, id: item.id, name: item.name || String(item.id) });
        }
      } else {
        errors.push({ error: describeSwapFailure(resp), id: item.id });
      }
    });

    const alertRepair =
      typeKey === 'cards'
        ? await repairCardAlerts({
            beastModeRemaps: buildCardAlertBeastModeRemaps(
              beastModeIdRemap,
              beastModeNumericRemap,
              cardBeastModeResolutions
            ),
            cardAlerts,
            cards: swappedCards,
            columnMap,
            droppedColumns,
            originId,
            pdpMap,
            tabId,
            targetId
          })
        : { issues: [], updated: 0 };
    for (const issue of alertRepair.issues) {
      if (issue.cardId == null || manualReview.some((m) => String(m.id) === String(issue.cardId))) continue;
      manualReview.push({ id: issue.cardId, name: issue.cardName });
    }

    const result = {
      alertIssues: alertRepair.issues,
      alertsUpdated: alertRepair.updated,
      attempted: items.map((i) => ({ id: i.id, name: i.name || String(i.id) })),
      count: items.length,
      droppedFilters,
      errors,
      failed: errors.length,
      manualReview,
      mergedInputs,
      skipped,
      succeeded
    };
    results.set(typeKey, result);
    onProgress?.({ count: items.length, result, status: 'done', typeKey });
  };

  await promisePool(
    typeRuns.flatMap((run) =>
      run.items.map((item, index) => async () => {
        run.responses[index] = await dispatchSwap(run.typeKey, item, {
          ...swapOptions,
          cachedDefinition: definitionsByItemKey?.get?.(makeItemKey(run.typeKey, item.id))?.definition
        }).catch((err) => ({ error: err?.message || String(err), success: false }));
        run.remaining--;
        if (run.remaining === 0) await finishType(run);
      })
    ),
    { concurrency: MIGRATION_WRITE_CONCURRENCY }
  );

  if ([...results.values()].some((result) => result.succeeded > 0)) {
    await recalculateLineageCounts([originId, targetId], tabId);
  }

  return results;
}

/**
 * Resolve card-level Beast Modes on a card definition whose name collides with a
 * target dataset Beast Mode. Each resolution targets one card-level Beast Mode
 * (by its origin legacyId):
 *   - `rename`: rename the card-level Beast Mode (references use its id, so they
 *     don't change); the card keeps its own copy under a non-colliding name.
 *   - `useTarget`: drop the card-level copy and repoint every reference (the
 *     `formulaId` legacyId and any `DOMO_BEAST_MODE(<id>)` nesting) onto the
 *     target dataset Beast Mode of the same name.
 * A resolution whose Beast Mode isn't on this card is skipped. Returns the
 * (possibly replaced) definition.
 */
function applyCardBeastModeResolutions(definition, resolutions) {
  let def = definition;
  for (const r of resolutions) {
    // Card-level Beast Modes live at `definition.formulas`, one level in from
    // the card response's root.
    const formulas = Array.isArray(def.definition?.formulas) ? def.definition.formulas : [];
    const entry = formulas.find((f) => f?.id === r.originLegacyId);
    if (!entry) continue;
    if (r.disposition === 'rename' && r.newName) {
      entry.name = r.newName;
    } else if (r.disposition === 'useTarget' && r.targetLegacyId) {
      // Drop the card-level copy first, then repoint references to the target.
      def.definition.formulas = formulas.filter((f) => f?.id !== r.originLegacyId);
      let json = JSON.stringify(def).replaceAll(r.originLegacyId, r.targetLegacyId);
      if (r.originTemplateId != null && r.targetTemplateId != null) {
        json = json.replaceAll(`DOMO_BEAST_MODE(${r.originTemplateId})`, `DOMO_BEAST_MODE(${r.targetTemplateId})`);
      }
      def = JSON.parse(json);
    }
  }
  return def;
}

/**
 * Build a Beast Mode create/update entry from a (column-rewritten) origin
 * template. Two transforms run first: repoint references to OTHER Beast Modes it
 * nests (origin numeric template id → the target id they were created under, via
 * `numericRemap`), then sweep origin-dataset-id references onto the target. The
 * result is then reduced to the shape Domo's create accepts.
 *
 * A nested Beast Mode references the ones it nests by NUMERIC template id
 * (`DOMO_BEAST_MODE(<id>)` in the expression), NOT by `calculation_<uuid>`
 * legacyId (that token is only how cards reference Beast Modes). The numeric
 * remap is a targeted structural rewrite (not a blind string sweep) since short
 * numeric ids collide easily; the dataset-id sweep that follows is a UUID, so
 * it's collision-safe and can't corrupt the remapped numeric ids.
 *
 * Critically, `functionTemplateDependencies` and `FUNCTION_TEMPLATE` links are
 * DROPPED: Domo derives the nesting server-side from the expression, and sending
 * them makes the bulk create reject a nested Beast Mode ("cannot contain another
 * calculation"). `persistedOnDataSource: true` and a single visible target
 * `DATA_SOURCE` link mark it as saved to the dataset.
 *
 * `overwriteOf` switches the entry from creating to replacing that (already
 * read) target template. Domo rejects an update that changes a Beast Mode's
 * links ("Function links cannot be updated using the update template
 * endpoint"), so the target's own links go back verbatim, and `legacyId`,
 * `locked`, and `owner` are left off so the target keeps its own (Domo reads an
 * absent field as unchanged) instead of inheriting the origin's.
 */
function buildBeastModeEntry(template, { currentUserId, name, numericRemap, originId, overwriteOf = null, targetId }) {
  const remapped = remapNestedBeastModeIds(JSON.parse(JSON.stringify(template)), numericRemap);
  const entry = JSON.parse(JSON.stringify(remapped).replaceAll(originId, targetId));
  delete entry.created;
  delete entry.lastModified;
  delete entry.checkSum;
  delete entry.legacyId;
  delete entry.functionTemplateDependencies;
  entry.name = name;
  entry.persistedOnDataSource = true;
  if (overwriteOf) {
    delete entry.locked;
    delete entry.owner;
    entry.id = overwriteOf.id;
    entry.links = overwriteOf.links || [];
    return entry;
  }
  entry.id = 0;
  entry.owner = currentUserId;
  entry.links = [{ resource: { id: targetId, type: 'DATA_SOURCE' }, visible: true }];
  return entry;
}

/**
 * Respell each referenced name that differs from the target schema's spelling
 * only by capitalization. Domo reads a column ref case-insensitively but
 * validates a card write against the exact spelling, so a card saying
 * `forecast owner` where the dataset says `Forecast Owner` is rejected.
 */
function buildCanonicalCaseMap(referencedNames, targetColumnTypes) {
  const schemaIndex = indexColumnNames(Object.keys(targetColumnTypes || {}));
  if (schemaIndex.size === 0) return {};
  const map = {};
  for (const name of referencedNames || []) {
    const canonical = resolveColumnName(name, schemaIndex);
    if (canonical && canonical !== name) map[name] = canonical;
  }
  return map;
}

function buildCardAlertBeastModeRemaps(idRemap, numericRemap, cardBeastModeResolutions) {
  const legacy = { ...(idRemap || {}) };
  const template = { ...(numericRemap || {}) };
  for (const r of cardBeastModeResolutions || []) {
    if (r?.disposition !== 'useTarget') continue;
    if (r.originLegacyId && r.targetLegacyId) legacy[r.originLegacyId] = r.targetLegacyId;
    if (r.originTemplateId != null && r.targetTemplateId != null) {
      template[String(r.originTemplateId)] = String(r.targetTemplateId);
    }
  }
  return { legacy, template };
}

/**
 * Build the dataflow version-history comment, capped at Domo's 253-char limit.
 * Drops the target name first, then the origin name, to stay under the cap.
 *
 * The input remap is stated as the primary action; the column-reference rename
 * count is a separate trailing sentence. This keeps the two facts distinct so a
 * same-name reconciliation (where only the column's type changed, so no
 * reference needs renaming) still reads as a deliberate remap instead of "0
 * column references", which looked like nothing happened.
 */
function buildDataflowVersionDescription(originName, targetName, count) {
  const max = 253;
  const refsSentence =
    count === 0 ? 'No column references needed renaming.' : `Renamed ${count} column reference${count === 1 ? '' : 's'}.`;
  const candidates = [];
  if (originName && targetName) {
    candidates.push(`Remapped ${originName} to ${targetName} via Domo Toolkit. ${refsSentence}`);
  }
  if (originName) {
    candidates.push(`Remapped ${originName} via Domo Toolkit. ${refsSentence}`);
  }
  candidates.push(`Remapped the input via Domo Toolkit. ${refsSentence}`);
  for (const candidate of candidates) {
    if (candidate.length <= max) return candidate;
  }
  return candidates[candidates.length - 1].slice(0, max);
}

/**
 * The ids of formulas a card references that its dataset can't supply.
 *
 * A card's formula list is a catalog: most entries are the dataset's own Beast
 * Modes, which migrate separately and are referenced by id, so
 * `putCardForMigration` leaves them out of the payload. But a card that has been
 * repointed before can still carry a formula persisted on a dataset it no longer
 * reads (Domo marks that template's `DATA_SOURCE` link `INCOMPATIBLE_LINK`), and
 * the card's field catalog gives such an entry no `sourceId` at all. Leaving one
 * of those out as if the dataset provided it makes Domo reject the whole card
 * ("The following formula(s) are missing from the definition or datasource"), so
 * they ride along as card-level formulas instead.
 *
 * Restricted to formulas the card actually references: a catalog can carry
 * hundreds it never uses, and converting those would bloat every card.
 */
function collectOrphanedFormulaIds(formulas, cardDefinition, formulaSourceById, datasetId) {
  const orphaned = new Set();
  // Without the card's own dataset id there is nothing to compare a formula's
  // source against, so calling any of them orphaned would be a guess.
  if (!datasetId) return orphaned;
  const candidates = formulas.filter(
    (f) => f?.id && f.persistedOnDataSource !== false && formulaSourceById.get(f.id) !== datasetId
  );
  if (candidates.length === 0) return orphaned;
  // Every reference to a formula lives outside the formula list itself, so that
  // key is skipped: it is nearly all of the definition's bulk, and an entry must
  // not count as a reference to itself.
  const references = JSON.stringify(cardDefinition, (key, value) => (key === 'formulas' ? undefined : value));
  for (const candidate of candidates) {
    if (references.includes(candidate.id)) orphaned.add(candidate.id);
  }
  return orphaned;
}

/**
 * Count the distinct origin columns this dataflow references that have an
 * effective remap. Read from the original definition (before any rewrite).
 * Unknown engines aren't column-rewritten, so they report 0.
 */
function countRemappedColumns(definition, columnMap, originId, engine) {
  let referenced;
  if (engine === 'mysql' || engine === 'redshift') {
    referenced = extractDataflowSqlColumnRefs(definition, originId).refs;
  } else if (engine === 'magic') {
    referenced = extractDataflowColumnRefs(definition);
  } else {
    return 0;
  }
  let count = 0;
  for (const name of referenced) {
    const to = columnMap?.[name];
    if (to != null && to !== name) count++;
  }
  return count;
}

/**
 * Translate a Beast Mode bulk-create rejection into something actionable, or
 * pass it through unchanged.
 *
 * The one translated case is Domo's `ILLEGAL_DEPTH`, whose raw body names only
 * the placeholder id: Domo lets a Beast Mode nest another but not one that
 * itself nests a third. A nested Beast Mode that was legal on the origin
 * therefore fails on the target as soon as one it nests lands on a target Beast
 * Mode that is itself nested, which is what reusing the target's same-named
 * Beast Mode ("keep") introduces. Creating a copy of that dependency instead
 * reproduces the origin's (legal) depth.
 */
function describeBeastModeCreateError(err) {
  const message = err?.message || String(err);
  if (!message.includes('ILLEGAL_DEPTH')) return message;
  return (
    'Domo allows only one level of Beast Mode nesting, and a Beast Mode this one nests is itself nested on the ' +
    "target. Create a copy of that nested Beast Mode instead of reusing the target's to flatten it."
  );
}

/**
 * Route a downstream dataset to the swap, after the checks that skip it outright.
 * Downstream datasets are always derived (views, fusions, or data models); the
 * indexed schema is cached by the column scan and fetched here only if absent.
 */
async function dispatchDatasetSwap(item, options) {
  let indexed = options.cachedDefinition;
  if (!indexed) {
    try {
      indexed = await fetchDatasetViewDefinitionInPage(item.id, options.tabId);
    } catch (err) {
      return { error: err?.message || String(err), success: false };
    }
  }
  // Both sides of the join would become the same dataset under one name, and the
  // joined side carries no alias, so its column refs stop resolving.
  if (options.originId !== options.targetId && enumerateViewSourceIds(indexed, item.id).includes(options.targetId)) {
    return {
      skipped: true,
      skipReason: 'already reads the target dataset, which would leave it reading that dataset twice',
      success: false
    };
  }
  // A data model's inputs live in a `model` node the swap walkers don't touch, so
  // letting it through would PUT an unchanged definition back over itself.
  if (isDataModelDefinition(indexed)) {
    return {
      skipped: true,
      skipReason: 'is a data model, whose inputs this tool cannot repoint',
      success: false
    };
  }
  return swapDatasetViewInput({
    cachedDefinition: indexed,
    columnMap: options.columnMap,
    droppedColumns: options.droppedColumns,
    originId: options.originId,
    tabId: options.tabId,
    targetColumnTypes: options.targetColumnTypes,
    targetId: options.targetId,
    viewId: item.id
  });
}

async function dispatchSwap(typeKey, item, options) {
  if (typeKey === 'alerts') {
    // Alerts carry no Beast Modes, so they skip every Beast Mode remap; only the
    // dataset repoint, column rewrite/drop, and PDP-policy resolution apply.
    return moveAlertToTarget({
      alertId: item.id,
      columnMap: options.columnMap,
      droppedColumns: options.droppedColumns,
      originId: options.originId,
      pdpMap: options.pdpMap,
      tabId: options.tabId,
      targetId: options.targetId
    });
  }
  if (typeKey === 'apps') {
    // Pro-code apps carry no Beast Modes, so they skip every Beast Mode remap;
    // only the column rewrite and the dataset-id repoint apply.
    return swapAppColumns({
      app: item,
      columnMap: options.columnMap,
      originId: options.originId,
      tabId: options.tabId,
      targetId: options.targetId
    });
  }
  if (typeKey === 'cards') {
    if (item.type && !DEFINITION_CARD_TYPES.has(item.type)) {
      return swapCardInputFast(item.id, options.originId, options.targetId, options.tabId);
    }
    return swapCardInput({
      beastModeIdRemap: options.beastModeIdRemap,
      beastModeNameByLegacyId: options.beastModeNameByLegacyId,
      beastModeNumericByLegacyId: options.beastModeNumericByLegacyId,
      beastModeNumericRemap: options.beastModeNumericRemap,
      cachedDefinition: options.cachedDefinition,
      cardBeastModeResolutions: options.cardBeastModeResolutions,
      cardId: item.id,
      columnMap: options.columnMap,
      droppedColumns: options.droppedColumns,
      knownColumnNames: options.knownColumnNames,
      originId: options.originId,
      tabId: options.tabId,
      targetColumnTypes: options.targetColumnTypes,
      targetId: options.targetId,
      urn: item.urn,
      useFullPath: options.useFullPath
    });
  }
  if (typeKey === 'datasets') {
    // Fusions and template/SQL views are different objects with different edit
    // APIs, not variants of one shape. A fusion saved through the template-view
    // PUT round-trips its compiled internal projection (aliased `mapping`) and
    // Domo rejects it ("Invalid alias 'mapping'"), so route fusions to their own
    // native path. Detect from the cached indexed schema (the scan caches it);
    // fall back to fetching it when no cache is present.
    return dispatchDatasetSwap(item, options);
  }
  if (typeKey === 'dataflows') {
    return swapDataflowInput({
      cachedDefinition: options.cachedDefinition,
      columnMap: options.columnMap,
      dataflowId: item.id,
      originId: options.originId,
      originName: options.originName,
      tabId: options.tabId,
      targetId: options.targetId,
      targetName: options.targetName
    });
  }
  if (typeKey === 'jupyterWorkspaces') {
    // A notebook binds whole datasets by alias and reads their columns in
    // freeform code, so only the binding is repointed; a rename or a drop comes
    // back as manual review instead.
    return swapJupyterWorkspaceInput({
      columnMap: options.columnMap,
      droppedColumns: options.droppedColumns,
      originId: options.originId,
      tabId: options.tabId,
      targetId: options.targetId,
      workspace: item
    });
  }
  return { error: `Unknown migrate type ${typeKey}`, success: false };
}

/**
 * Remove filters Domo rejects on write: value-less IN filters (except quick and
 * card-fed ones, which rest value-less) and filters or slicers on a column
 * neither dataset has, which Analyzer itself drops on open.
 *
 * @returns {number} How many filters and slicers were removed.
 */
function dropUnsaveableCardFilters(definition, knownColumnNames = []) {
  const cardDefinition = definition?.definition;
  if (!cardDefinition || typeof cardDefinition !== 'object') return 0;
  const subscriptions = cardDefinition.subscriptions;
  const knownColumns = new Set((knownColumnNames || []).map((name) => name.toLowerCase()));
  const formulaIds = new Set(
    (Array.isArray(definition?.definition?.formulas) ? definition.definition.formulas : [])
      .map((formula) => formula?.id)
      .filter(Boolean)
  );
  const isMissingColumn = (filter) =>
    knownColumns.size > 0 &&
    !filter?.formulaId &&
    typeof filter?.column === 'string' &&
    !filter.column.startsWith('calculation_') &&
    !formulaIds.has(filter.column) &&
    !knownColumns.has(filter.column.toLowerCase());
  // A definition read with `variables: true` returns slicers as `controls`, otherwise as `slicers`.
  let removedSlicers = 0;
  for (const key of ['controls', 'slicers']) {
    if (!Array.isArray(cardDefinition[key])) continue;
    const kept = cardDefinition[key].filter((slicer) => !isMissingColumn(slicer));
    removedSlicers = Math.max(removedSlicers, cardDefinition[key].length - kept.length);
    cardDefinition[key] = kept;
  }
  let removed = removedSlicers;
  const controlColumns = new Set(
    (Array.isArray(cardDefinition.controls) ? cardDefinition.controls : [])
      .map((control) => control?.column)
      .filter((column) => typeof column === 'string')
  );
  for (const subscription of Object.values(subscriptions && typeof subscriptions === 'object' ? subscriptions : {})) {
    if (!Array.isArray(subscription?.filters)) continue;
    subscription.filters = subscription.filters.filter((filter) => {
      const valueless =
        filter?.filterType === 'LEGACY' &&
        (filter.operand === 'IN' || filter.operand === 'NOT_IN') &&
        Array.isArray(filter.values) &&
        filter.values.length === 0 &&
        !filter.sourceCardURN &&
        !controlColumns.has(filter.column);
      const dead = valueless || isMissingColumn(filter);
      if (dead) removed++;
      return !dead;
    });
  }
  return removed;
}

/**
 * Pull the created-function entries out of a `POST /functions/bulk/template`
 * response, in request order, so callers can resolve new legacyIds positionally
 * (collision-safe when duplicate names exist). Tolerant of the response being a
 * bare array or wrapping the created list under a known key.
 */
function extractCreatedFunctions(response) {
  if (!response) return [];
  if (Array.isArray(response)) return response;
  for (const key of ['create', 'created', 'functions', 'results', 'templates']) {
    if (Array.isArray(response[key])) return response[key];
  }
  return [];
}

/**
 * Respell a label that is its own node's column name in different
 * capitalization, such as a quick filter's `name` beside its `column`. The
 * column rewriter leaves a label alone, so one left saying `forecast owner` next
 * to a `Forecast Owner` column can still fail Domo's schema check on write.
 */
function matchLabelsToColumns(node) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) matchLabelsToColumns(item);
    return;
  }
  const { column, name } = node;
  if (
    typeof name === 'string' &&
    typeof column === 'string' &&
    name !== column &&
    name.toLowerCase() === column.toLowerCase()
  ) {
    node.name = column;
  }
  for (const value of Object.values(node)) matchLabelsToColumns(value);
}

/**
 * Migrate dataset-saved Beast Modes onto the target, returning two origin →
 * target remaps the card swap consumes: `idRemap` (legacyId → legacyId) for the
 * card's own Beast Mode references, and `numericRemap` (numeric template id →
 * numeric template id) for nested `DOMO_BEAST_MODE(<id>)` references.
 *
 * Per Beast Mode, the user's choice (from `beastModeChoices`, keyed by origin
 * id) decides the disposition:
 *   - keep:      reuse the same-named Beast Mode already on the target.
 *   - overwrite: replace that target Beast Mode's definition with this one.
 *   - create / rename (default): create a new Beast Mode on the target.
 * Column refs are rewritten via `columnMap` before any write.
 *
 * Nested Beast Modes (one whose formula nests another, e.g.
 * `bm3 = CONCAT(DOMO_BEAST_MODE(bm1), DOMO_BEAST_MODE(bm2))`) reference the ones
 * they nest by ORIGIN numeric template id, which doesn't exist on the target. To
 * handle them:
 *   1. keep/overwrite mappings seed `numericRemap` (and `idRemap`) up front
 *      (their target ids are known immediately), so any create that nests them
 *      resolves.
 *   2. creates are split into dependency-ordered WAVES (Kahn topological sort on
 *      each template's `functionTemplateDependencies`); each wave is built with
 *      the accumulated `numericRemap` applied, so its nested references point at
 *      the target ids of already-created Beast Modes.
 *   3. after each wave's create, new ids are read positionally from the
 *      order-preserving bulk response (collision-safe for duplicate names),
 *      falling back to a name re-read only for any the response didn't surface.
 */
async function migrateBeastModes({
  beastModeChoices,
  columnMap,
  definitionsByItemKey,
  originBeastModes,
  originId,
  selectedBeastModes,
  tabId,
  targetBeastModes,
  targetId
}) {
  const errors = [];
  // Two remaps, both origin -> target. `idRemap` (legacyId -> legacyId) repoints
  // CARD references to Beast Modes (cards reference them by `calculation_<uuid>`).
  // `numericRemap` (numeric template id -> numeric template id) repoints
  // BEAST-MODE-to-Beast-Mode references (a nested Beast Mode nests others by
  // `DOMO_BEAST_MODE(<id>)`). Both are returned: the card swap uses idRemap for
  // its own references and numericRemap for any nested formulas it embeds.
  const idRemap = {};
  const nameByLegacyId = {};
  const numericRemap = {};
  const originBeastModeNames = new Map(
    [...(originBeastModes || []), ...selectedBeastModes]
      .filter((bm) => bm?.id != null)
      .map((bm) => [String(bm.id), bm.name || String(bm.id)])
  );
  const targetByName = new Map((targetBeastModes || []).map((b) => [b.name, b]));
  const targetIdsBefore = new Set((targetBeastModes || []).map((b) => String(b.id)));
  const applyRemap = hasEffectiveMapping(columnMap);
  const toCreate = [];
  const toUpdate = [];
  let succeeded = 0;

  // Fetch the current user's ID so we can set it as the owner on created Beast Modes.
  // The API rejects creates with owner set to another user.
  const currentUserId = await getCurrentUserId(tabId).catch(() => null);
  if (!currentUserId) {
    return {
      errors: [{ error: 'Could not determine current user ID', id: 'all' }],
      idRemap: {},
      nameByLegacyId: {},
      numericRemap: {},
      succeeded: 0
    };
  }

  const mapIds = (origin, target, name = target?.name) => {
    if (origin?.legacyId && target?.legacyId) idRemap[origin.legacyId] = target.legacyId;
    if (target?.legacyId && name) nameByLegacyId[target.legacyId] = name;
    if (origin?.id != null && target?.id != null) numericRemap[String(origin.id)] = String(target.id);
  };

  // Classify each selected Beast Mode. keep/overwrite seed `idRemap` immediately
  // (their target ids are known), so dependent creates can reference them; the
  // actual overwrite writes are deferred until after creates so an overwrite that
  // references a freshly-created Beast Mode also resolves.
  for (const bm of selectedBeastModes) {
    try {
      const cached = definitionsByItemKey?.get?.(makeItemKey('beastModes', bm.id))?.definition;
      const template = cached || (await getFunctionTemplate(bm.id, tabId));
      // A definition that didn't come back is this Beast Mode's failure alone,
      // reported and skipped so it can't abort the whole migration downstream
      // (every create/overwrite record below assumes a usable template).
      if (!template) {
        errors.push({ error: `Could not read the definition of "${bm.name || bm.id}"`, id: bm.id });
        continue;
      }
      const rewritten = applyRemap ? rewriteBeastModeColumns(template, columnMap) : template;
      const choice = beastModeChoices?.[bm.id] || {};
      const disposition = choice.disposition || 'create';

      if (disposition === 'keep') {
        const existing = targetByName.get(bm.name);
        if (existing) {
          mapIds(bm, existing);
          succeeded++;
        } else {
          errors.push({ error: `No Beast Mode named "${bm.name}" on the target to keep`, id: bm.id });
        }
        continue;
      }

      if (disposition === 'overwrite') {
        const existing = targetByName.get(bm.name);
        if (!existing) {
          errors.push({ error: `No Beast Mode named "${bm.name}" on the target to overwrite`, id: bm.id });
          continue;
        }
        // Seed the remap now (the target Beast Mode already exists regardless of
        // whether the overwrite write succeeds); build the entry after creates.
        mapIds(bm, existing);
        toUpdate.push({ name: bm.name, origin: bm, target: existing, template: rewritten });
        continue;
      }

      // create (default) or rename
      const name = disposition === 'rename' && choice.newName ? choice.newName : bm.name;
      toCreate.push({ name, origin: bm, template: rewritten });
    } catch (err) {
      errors.push({ error: err?.message || String(err), id: bm.id });
    }
  }

  // Read back by name what a wave's bulk response didn't surface positionally.
  // Called per wave, not after the last one: a later wave nests these, so leaving
  // them unmapped would trip its dangling guard over a dependency that exists.
  const resolveCreatedByName = async (unresolved) => {
    let refByName;
    try {
      refByName = new Map((await getDatasetFunctions(targetId, tabId)).map((b) => [b.name, b]));
    } catch (err) {
      for (const c of unresolved) errors.push({ error: err?.message || String(err), id: c.origin.id });
      return;
    }
    for (const c of unresolved) {
      const found = refByName.get(c.name);
      if (found) {
        mapIds(c.origin, found);
        succeeded++;
      } else {
        errors.push({ error: `Created Beast Mode "${c.name}" not found on the target`, id: c.origin.id });
      }
    }
  };

  // Create in dependency-ordered waves, extending both remaps after each wave.
  if (toCreate.length > 0) {
    const waves = orderBeastModeCreateWaves(toCreate);
    for (const wave of waves) {
      const unresolved = [];
      const buildable = [];
      for (const c of wave) {
        // Safety net: a nested Beast Mode whose dependency wasn't migrated (an
        // earlier failure, or a UI regression that let a dependency be dropped)
        // would still reference the origin's numeric id and dangle on the
        // target. `functionTemplateDependencies` is Domo's authoritative dep
        // list, but only the origin dataset's own Beast Modes are being remapped:
        // a nested Variable is instance-level and a Beast Mode saved elsewhere
        // belongs to another dataset, so both keep the same id on the target.
        const missing = (c.template.functionTemplateDependencies || [])
          .map(String)
          .filter((d) => d !== String(c.origin?.id) && originBeastModeNames.has(d) && !numericRemap[d]);
        if (missing.length > 0) {
          const named = missing.map((d) => `"${originBeastModeNames.get(d)}"`).join(', ');
          errors.push({
            error:
              `"${c.name}" nests ${named}, which ${missing.length === 1 ? "wasn't" : "weren't"} migrated; ` +
              'skipped to avoid a broken formula',
            id: c.origin.id
          });
          continue;
        }
        const entry = buildBeastModeEntry(c.template, { currentUserId, name: c.name, numericRemap, originId, targetId });
        buildable.push({ entry, record: c });
      }
      if (buildable.length === 0) continue;
      // Prefer the order-preserving bulk response (collision-safe for duplicate
      // names); anything it doesn't surface falls through to a name re-read.
      const recordCreated = (batch, response) => {
        const created = extractCreatedFunctions(response);
        batch.forEach((b, i) => {
          if (created[i]) {
            mapIds(b.record.origin, created[i], b.record.name);
            succeeded++;
          } else {
            unresolved.push(b.record);
          }
        });
      };
      const create = (batch) =>
        withRetry(() => createDatasetFunctions({ functions: batch.map((b) => b.entry), tabId }), {
          profile: RETRY_REJECTED
        });
      try {
        recordCreated(buildable, await create(buildable));
      } catch (err) {
        if (buildable.length === 1 || !isDefiniteClientError(err)) {
          const error = describeBeastModeCreateError(err);
          for (const b of buildable) errors.push({ error, id: b.record.origin.id });
          continue;
        }
        // Domo refused the wave, so create each on its own to find the one it
        // refuses. One that now exists on the target and didn't before has landed.
        let presentByName;
        try {
          presentByName = new Map((await getDatasetFunctions(targetId, tabId)).map((b) => [b.name, b]));
        } catch {
          const error = describeBeastModeCreateError(err);
          for (const b of buildable) errors.push({ error, id: b.record.origin.id });
          continue;
        }
        for (const b of buildable) {
          const present = presentByName.get(b.record.name);
          if (present && !targetIdsBefore.has(String(present.id))) {
            mapIds(b.record.origin, present, b.record.name);
            succeeded++;
            continue;
          }
          try {
            recordCreated([b], await create([b]));
          } catch (itemErr) {
            errors.push({ error: describeBeastModeCreateError(itemErr), id: b.record.origin.id });
          }
        }
      }
      if (unresolved.length > 0) await resolveCreatedByName(unresolved);
    }
  }

  // Overwrites run last so their references to freshly-created Beast Modes
  // resolve through the now-complete `numericRemap`.
  if (toUpdate.length > 0) {
    const writes = [];
    for (const u of toUpdate) {
      // The target's own template, not its search hit: the update has to send the
      // target's links back exactly as Domo stored them.
      let target;
      try {
        target = await getFunctionTemplate(u.target.id, tabId);
      } catch (err) {
        errors.push({ error: err?.message || String(err), id: u.origin.id });
        continue;
      }
      writes.push({
        entry: buildBeastModeEntry(u.template, {
          currentUserId,
          name: u.name,
          numericRemap,
          originId,
          overwriteOf: target,
          targetId
        }),
        record: u
      });
    }
    if (writes.length > 0) {
      const write = (chunk) => updateDatasetFunctions({ functions: chunk.map((w) => w.entry), tabId });
      const outcomes = await batchWithFallback(writes, {
        chunkSize: BEAST_MODE_UPDATE_CHUNK_SIZE,
        profile: RETRY_SAFE,
        sendBatch: write,
        sendOne: (w) => write([w])
      });
      // Both remaps were already seeded for overwrites during classification.
      for (const outcome of outcomes) {
        if (outcome.ok) succeeded++;
        else errors.push({ error: outcome.error?.message || String(outcome.error), id: outcome.item.record.origin.id });
      }
    }
  }

  return { errors, idRemap, nameByLegacyId, numericRemap, succeeded };
}

/**
 * Point every conditional format on a card at the dataset the card now reads.
 *
 * Domo requires a conditional format's own `dataSourceId` to match the card's
 * datasource and rejects the save otherwise ("conditional format data source id
 * does not match card"). A card that has been repointed before can still carry
 * rules naming a dataset it no longer reads at all, and the origin -> target
 * sweep only rewrites the origin's id, so those survive and block the write.
 * The id is normalized rather than the rule dropped: a rule whose column doesn't
 * exist on the target simply never matches, which is recoverable, while deleting
 * the user's formatting is not.
 */
function normalizeConditionalFormatDatasets(definition, targetId) {
  const formats = definition?.definition?.conditionalFormats;
  if (!Array.isArray(formats)) return;
  for (const format of formats) {
    if (format?.condition?.dataSourceId) format.condition.dataSourceId = targetId;
    if (format?.dataSourceId) format.dataSourceId = targetId;
  }
}

/**
 * Split Beast Mode create records into dependency-ordered waves so a nested
 * Beast Mode is always created AFTER the ones it nests. Dependency `B → A` is
 * read straight from B's template `functionTemplateDependencies` (Domo's
 * authoritative numeric list of the Beast Modes B nests), restricted to records
 * also being created here. Waves are emitted via Kahn's algorithm: each wave is
 * the set of records whose dependencies have all been emitted. A dependency
 * cycle (which Domo itself forbids for Beast Modes) can't drain to empty, so the
 * remaining records are emitted as one final wave in their original order and
 * the existing per-create error path reports any that then fail.
 *
 * @param {Array<{name: string, origin: {id: any}, template: Object}>} createRecords
 * @returns {Array<Array<{name: string, origin: Object, template: Object}>>}
 */
function orderBeastModeCreateWaves(createRecords) {
  const n = createRecords.length;
  // index by origin numeric id so a dependency id resolves to its record.
  const indexById = new Map();
  createRecords.forEach((r, i) => {
    if (r.origin?.id != null) indexById.set(String(r.origin.id), i);
  });
  // deps[i] = set of indices record i depends on (the Beast Modes it nests that
  // are also being created here; deps satisfied by keep/overwrite are already
  // resolved up front and don't gate ordering).
  const deps = createRecords.map((r, i) => {
    const set = new Set();
    for (const d of r.template?.functionTemplateDependencies || []) {
      const j = indexById.get(String(d));
      if (j != null && j !== i) set.add(j);
    }
    return set;
  });

  const remaining = new Set(Array.from({ length: n }, (_, i) => i));
  const emitted = new Set();
  const waves = [];
  while (remaining.size > 0) {
    const wave = [];
    for (const i of remaining) {
      let ready = true;
      for (const d of deps[i]) {
        if (!emitted.has(d)) {
          ready = false;
          break;
        }
      }
      if (ready) wave.push(i);
    }
    if (wave.length === 0) {
      // Cycle (or self-reference) — emit the rest in original order and let the
      // create path surface any failure.
      waves.push(
        Array.from(remaining)
          .sort((a, b) => a - b)
          .map((i) => createRecords[i])
      );
      break;
    }
    for (const i of wave) {
      remaining.delete(i);
      emitted.add(i);
    }
    waves.push(wave.map((i) => createRecords[i]));
  }
  return waves;
}

/**
 * Recompute each dataset's stored card/alert/DataFlow/DataSet tallies and
 * re-publish them to the search index. Domo keeps those as running deltas that
 * only the card-move endpoint updates, so a card the migration had to rewrite
 * instead (column remap, Beast Modes, dropped columns, a drill) leaves both
 * datasets showing their pre-migration counts forever. Best effort: it needs the
 * DataSet Admin grant, and the migration is correct without it.
 */
async function recalculateLineageCounts(datasetIds, tabId) {
  return executeInPage(
    async (datasetIds) => {
      await Promise.allSettled(
        datasetIds.map((id) =>
          fetch(`/api/data/v1/lineage/admin/DATA_SOURCE/${id}/queueImpactRecalculate`, {
            credentials: 'include',
            method: 'POST'
          })
        )
      );
      return { success: true };
    },
    [datasetIds],
    tabId
  );
}

/**
 * Repoint a Beast Mode template's nested references (the OTHER Beast Modes it
 * nests) from origin numeric template ids onto their target ids, in the three
 * places Domo stores them: `DOMO_BEAST_MODE(<id>)` tokens in the expression,
 * the `functionTemplateDependencies` id list, and `FUNCTION_TEMPLATE` links.
 * Mutates and returns the passed template. A no-op when `numericRemap` is empty
 * or an id isn't mapped (left as-is, then surfaced by the dangling-ref guard).
 */
function remapNestedBeastModeIds(template, numericRemap) {
  if (!template || typeof template !== 'object' || !numericRemap) return template;
  if (typeof template.expression === 'string') {
    template.expression = template.expression.replace(/DOMO_BEAST_MODE\(\s*(\d+)\s*\)/g, (match, id) => {
      const to = numericRemap[id];
      return to ? `DOMO_BEAST_MODE(${to})` : match;
    });
  }
  if (Array.isArray(template.functionTemplateDependencies)) {
    template.functionTemplateDependencies = template.functionTemplateDependencies.map((d) => numericRemap[String(d)] || d);
  }
  if (Array.isArray(template.links)) {
    for (const link of template.links) {
      if (link?.resource?.type === 'FUNCTION_TEMPLATE') {
        const to = numericRemap[String(link.resource.id)];
        if (to) link.resource.id = to;
      }
    }
  }
  return template;
}

async function repairCardAlerts({
  beastModeRemaps,
  cardAlerts,
  cards,
  columnMap,
  droppedColumns,
  originId,
  pdpMap,
  tabId,
  targetId
}) {
  if (cards.length === 0) return { issues: [], updated: 0 };
  if (cardAlerts instanceof Error) {
    return {
      issues: [
        {
          cardId: null,
          error: `Couldn't look up the migrated cards' alerts (${cardAlerts.message}), so any alerts on them still point at the origin dataset.`
        }
      ],
      updated: 0
    };
  }

  const alertsByCardId = new Map();
  for (const alert of cardAlerts || []) {
    if (alert?.id == null || alert.resourceId == null) continue;
    const key = String(alert.resourceId);
    if (!alertsByCardId.has(key)) alertsByCardId.set(key, []);
    alertsByCardId.get(key).push(alert);
  }

  const lastSwapAt = Date.now();
  const repoint = (alert) =>
    repointCardAlert({
      alertId: alert.id,
      beastModeLegacyRemap: beastModeRemaps.legacy,
      beastModeTemplateRemap: beastModeRemaps.template,
      columnMap,
      droppedColumns,
      originId,
      pdpMap,
      tabId,
      targetId
    }).catch((err) => ({ error: err?.message || String(err), retryable: true, success: false }));

  const failures = [];
  let updated = 0;
  for (const card of cards) {
    for (const alert of alertsByCardId.get(String(card.id)) || []) {
      const resp = await repoint(alert);
      if (resp.success) {
        if (!resp.unchanged) updated++;
      } else {
        failures.push({ alert, card, resp });
      }
    }
  }

  // Right after the swap, Domo may still validate a card alert against the origin dataset.
  const retryable = failures.filter((f) => f.resp.status === 400 || f.resp.status >= 500 || f.resp.retryable);
  if (retryable.length > 0) {
    const wait = lastSwapAt + CARD_ALERT_RETRY_DELAY_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    for (const failure of retryable) {
      const resp = await repoint(failure.alert);
      failure.resp = resp;
      if (resp.success && !resp.unchanged) updated++;
    }
  }

  const issues = failures
    .filter((f) => !f.resp.success)
    .map((f) => ({
      alertId: f.alert.id,
      alertName: f.alert.name || String(f.alert.id),
      cardId: f.card.id,
      cardName: f.card.name || String(f.card.id),
      error: describeSwapFailure(f.resp)
    }));
  return { issues, updated };
}

/**
 * The view output columns a set of dropped ORIGIN columns takes with it. Only
 * columns the view uses purely as plain selected columns resolve to an output;
 * one it also filters, joins, groups, or sorts on, or one feeding a calculated
 * column, resolves to nothing and is left in place. Re-derived from the
 * definition about to be written, so the same rule that gated the Drop choice in
 * the UI decides what actually gets removed.
 */
function resolveViewDropOutputs(viewDefinition, droppedColumns, originId) {
  if (!Array.isArray(droppedColumns) || droppedColumns.length === 0) return [];
  const droppable = collectViewDroppableColumns(viewDefinition, findOriginAliases(viewDefinition, originId), originId);
  const outputs = new Set();
  for (const column of droppedColumns) {
    for (const output of droppable.get(column) || []) outputs.add(output);
  }
  return [...outputs];
}

/** Set the auditable version-history comment on the dataflow's new version. */
function setDataflowVersionDescription(definition, originName, targetName, count) {
  if (!definition || typeof definition !== 'object') return;
  const description = buildDataflowVersionDescription(originName, targetName, count);
  definition.onboardFlowVersion = { ...(definition.onboardFlowVersion || {}), description };
}

function withConditionalFormatColumns(card, columns) {
  const formats = card?.definition?.conditionalFormats;
  if (!Array.isArray(formats)) return card;
  return {
    ...card,
    definition: { ...card.definition, conditionalFormats: repointConditionalFormatColumns(formats, columns) }
  };
}
