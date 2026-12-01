import {
  AlertDialog,
  Autocomplete,
  Button,
  Card,
  EmptyState,
  Label,
  Link,
  ListBox,
  ListLayout,
  Popover,
  ScrollShadow,
  SearchField,
  Separator,
  Spinner,
  Tooltip,
  useFilter,
  Virtualizer
} from '@heroui/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Alert } from '@/components/Alert';
import { ObjectTypeIcon } from '@/components/ObjectTypeIcon';
import { ColumnUsagesButton, ColumnUsagesModal } from '@/components/views/ColumnUsagesModal';
import { DataflowCollisionAlert, DataflowCollisionModal } from '@/components/views/DataflowCollisionAlert';
import { DataList } from '@/components/views/DataList';
import { ExcludeButton } from '@/components/views/ExcludeButton';
import { ViewHeader } from '@/components/views/ViewHeader';
import { useParallelFetches } from '@/hooks/useParallelFetches';
import { useStatusBar } from '@/hooks/useStatusBar';
import { useViewReady } from '@/hooks/useViewReady';
import { DataListItem } from '@/models/DataListItem';
import { DomoContext } from '@/models/DomoContext';
import { DomoObject } from '@/models/DomoObject';
import { getObjectType } from '@/models/DomoObjectType';
import { scanContentForColumns } from '@/services/columnReferences';
import { getDatasetColumns } from '@/services/datasets';
import { getDatasetFunctions } from '@/services/functions';
import { getDownstreamCards, getDownstreamCardsRaw, getDownstreamLineage } from '@/services/migrateDownstreamContent';
import { findAppColumnCollisions, getDownstreamApps } from '@/services/proCodeApps';
import { remapDatasetColumns } from '@/services/remapDatasetColumns';
import { detectBrokenViewColumns, repairViewColumns } from '@/services/repairViewColumns';
import { describeViewOutputDrop, isColumnDroppable } from '@/utils/columnDrops';
import { suggestReplacement } from '@/utils/columnMatching';
import { indexColumnNames, isBrokenColumnReference, resolveColumnName } from '@/utils/columnOrphans';
import { isDatasetTypeId, isViewOrFusionType } from '@/utils/datasetTypes';
import { pathnameOf } from '@/utils/general';
import { buildRefreshAction, buildReloadAction } from '@/utils/headerActions';
import { getSidepanelData } from '@/utils/sidepanel';
import IconArrowLeft from '@icons/arrow-left.svg?react';
import IconArrowRight from '@icons/arrow-right.svg?react';
import IconCheck from '@icons/check.svg?react';
import IconColumnEdit from '@icons/column-edit.svg?react';
import IconExclamationTriangle from '@icons/exclamation-triangle.svg?react';
import IconWand from '@icons/wand.svg?react';
import IconX from '@icons/x.svg?react';

import { AlertStatusIcon } from '../AlertStatusIcon';

const REMAP_TYPES = [{ key: 'beastModes' }, { key: 'cards' }, { key: 'dataflows' }, { key: 'datasets' }, { key: 'apps' }];

const TYPE_KEY_TO_DOMO_TYPE = {
  apps: 'RYUU_APP',
  beastModes: 'BEAST_MODE_FORMULA',
  cards: 'CARD',
  dataflows: 'DATAFLOW_TYPE',
  datasets: 'DATA_SOURCE'
};

// Sentinels for a column's mapping choice, matching Migrate Content so the two
// views read the same way. UNMAPPED = leave it alone; DROP = remove the column
// (only offered where it's safe). Any other value is a target column name.
const UNMAPPED = '__unmapped__';
const DROP = '__drop__';

export function RemapColumnsView({ currentContext = null, instance = null, onBackToDefault = null, onStatusUpdate = null }) {
  const [isLoading, setIsLoading] = useState(true);
  const [datasetId, setDatasetId] = useState(null);
  const [datasetName, setDatasetName] = useState('');
  const [origin, setOrigin] = useState('');
  const [tabId, setTabId] = useState(null);

  const [schemaColumns, setSchemaColumns] = useState([]);
  const [scanResult, setScanResult] = useState(null);
  const [isScanning, setIsScanning] = useState(false);
  const [scanError, setScanError] = useState(null);

  // One choice per broken column, keyed by the column's stable row key:
  // UNMAPPED | DROP | <replacement column name>. Seeded once from detection.
  const [columnChoices, setColumnChoices] = useState({});
  const [seededChoices, setSeededChoices] = useState(false);

  // Stored as exclusions, not selections, so an item unchecked before its column
  // is mapped stays unchecked once a mapping makes it affected.
  const [excludedIds, setExcludedIds] = useState(() => new Set());
  const [usagesTarget, setUsagesTarget] = useState({ isOpen: false, key: null });
  const [collisionTarget, setCollisionTarget] = useState({ isOpen: false, name: null });
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [transferStatus, setTransferStatus] = useState({});
  const [isTransferring, setIsTransferring] = useState(false);
  // 'map' = choose a replacement (or drop) per broken column; 'select' = pick
  // which downstream content to rewrite, then apply. Opposite order from Migrate
  // Content, whose first page is the selection and whose second is the columns.
  const [page, setPage] = useState('map');

  // Auto Map: one click fills every broken column with its nearest-named match.
  // `autoMapStatus` drives the button's transient feedback ('idle' | 'mapping' |
  // 'done'); the confirm dialog only interrupts once the user has hand-edited a
  // row (`choicesDirty`), so their own mappings aren't silently overwritten.
  const [autoMapStatus, setAutoMapStatus] = useState('idle');
  const [autoMapConfirmOpen, setAutoMapConfirmOpen] = useState(false);
  const [choicesDirty, setChoicesDirty] = useState(false);
  const autoMapTimersRef = useRef([]);

  // View self-repair (second detection axis, views only): the open view's OWN
  // input references that a source dataset renamed/dropped.
  const [isView, setIsView] = useState(false);
  const [viewDefinition, setViewDefinition] = useState(null);
  const [brokenViewColumns, setBrokenViewColumns] = useState([]);
  const [isDetectingView, setIsDetectingView] = useState(false);
  const [viewDetectionDone, setViewDetectionDone] = useState(false);

  const mountedRef = useRef(true);
  const { showStatus } = useStatusBar(onStatusUpdate);

  useEffect(() => {
    mountedRef.current = true;
    loadData();
    return () => {
      mountedRef.current = false;
      autoMapTimersRef.current.forEach(clearTimeout);
    };
  }, []);

  const loadData = async () => {
    try {
      const data = await getSidepanelData(instance);
      if (!data || data.type !== 'remapColumns') {
        onBackToDefault?.();
        return;
      }
      const context = data.currentContext ? DomoContext.fromJSON(data.currentContext) : null;
      if (!context || !isDatasetTypeId(context.domoObject?.typeId)) {
        onStatusUpdate?.('Error', 'Remap Columns requires a dataset in scope.', 'danger');
        onBackToDefault?.();
        return;
      }
      setDatasetId(context.domoObject.id);
      setDatasetName(
        context.domoObject?.metadata?.name || context.domoObject?.metadata?.displayName || `DataSet ${context.domoObject.id}`
      );
      setOrigin(context.domoObject?.baseUrl || '');
      setTabId(context.tabId);
      setIsView(isViewOrFusionType(context.domoObject?.metadata?.details));
    } catch (error) {
      console.error('[RemapColumnsView] Error loading data:', error);
      onStatusUpdate?.('Error', error.message || 'Failed to load context.', 'danger');
    } finally {
      if (mountedRef.current) setIsLoading(false);
    }
  };

  // Current dataset schema — the source of valid "new" column names and the
  // reference set that makes a downstream column reference count as "orphaned"
  // (referenced but no longer present).
  useEffect(() => {
    if (!datasetId) return;
    let cancelled = false;
    getDatasetColumns({ datasetId, tabId })
      .then((cols) => {
        if (!cancelled) setSchemaColumns(Array.isArray(cols) ? cols : []);
      })
      .catch(() => {
        if (!cancelled) setSchemaColumns([]);
      });
    return () => {
      cancelled = true;
    };
  }, [datasetId, tabId]);

  // Second detection axis (views only): scan the open view's OWN definition for
  // input references its source datasets no longer have. Non-views have nothing
  // to detect, so they settle immediately and never block the "nothing to do"
  // bail below.
  useEffect(() => {
    if (!datasetId) return;
    if (!isView) {
      setViewDetectionDone(true);
      return;
    }
    let cancelled = false;
    setIsDetectingView(true);
    setViewDetectionDone(false);
    detectBrokenViewColumns({ tabId, viewId: datasetId })
      .then((detection) => {
        if (cancelled) return;
        setViewDefinition(detection.viewDefinition);
        setBrokenViewColumns(detection.broken);
      })
      .catch((err) => {
        if (!cancelled) console.error('[RemapColumnsView] View repair detection failed:', err);
      })
      .finally(() => {
        if (cancelled) return;
        setIsDetectingView(false);
        setViewDetectionDone(true);
      });
    return () => {
      cancelled = true;
    };
  }, [datasetId, isView, tabId]);

  const specs = useMemo(() => {
    if (!datasetId) return [];
    let lineagePromise = null;
    const lineage = () => {
      if (!lineagePromise) lineagePromise = getDownstreamLineage(datasetId, tabId);
      return lineagePromise;
    };
    // Cards and pro-code apps both come from the dataset → cards endpoint. Share
    // one in-flight fetch so it isn't hit twice (mirrors the lineage promise).
    let cardsRawPromise = null;
    const cardsRaw = () => {
      if (!cardsRawPromise) cardsRawPromise = getDownstreamCardsRaw(datasetId, tabId);
      return cardsRawPromise;
    };
    return [
      { fetch: async () => ({ items: await getDatasetFunctions(datasetId, tabId) }), key: 'beastModes' },
      { fetch: async () => ({ items: await getDownstreamCards(datasetId, tabId, await cardsRaw()) }), key: 'cards' },
      { fetch: async () => ({ items: await getDownstreamApps(datasetId, tabId, await cardsRaw()) }), key: 'apps' },
      {
        fetch: async () => {
          const { datasets } = await lineage();
          return { items: datasets };
        },
        key: 'datasets'
      },
      {
        fetch: async () => {
          const { dataflows } = await lineage();
          return { items: dataflows };
        },
        key: 'dataflows'
      }
    ];
  }, [datasetId, tabId]);

  const { isFullyLoaded, loadedCount, loadingCount, refresh, results } = useParallelFetches(specs);

  // Every loaded downstream item, by type, used both to scan for column
  // references and to resolve a usage back to its full record (for the card urn,
  // names, links).
  const allItemsByType = useMemo(() => {
    const acc = { apps: [], beastModes: [], cards: [], dataflows: [], datasets: [] };
    for (const t of REMAP_TYPES) {
      const r = results[t.key];
      acc[t.key] = r?.status === 'loaded' ? r.items?.items || [] : [];
    }
    return acc;
  }, [results]);

  const totalAvailable = useMemo(
    () => REMAP_TYPES.reduce((sum, t) => sum + allItemsByType[t.key].length, 0),
    [allItemsByType]
  );

  // Every downstream card (parents and drills) keyed by id, so the column-usages
  // modal can resolve a drill's parent card and nest it correctly.
  const cardsById = useMemo(() => {
    const m = new Map();
    for (const c of allItemsByType.cards) m.set(String(c.id), c);
    return m;
  }, [allItemsByType]);

  // Scan all downstream content once it has loaded. The scan caches each item's
  // definition (reused at apply time) and tells us which columns each references,
  // which is how orphaned (now-missing) columns are discovered.
  useEffect(() => {
    if (!isFullyLoaded || !datasetId || totalAvailable === 0) return;
    let cancelled = false;
    setIsScanning(true);
    setScanError(null);
    scanContentForColumns({ originId: datasetId, selectedItems: allItemsByType, tabId })
      .then((result) => {
        if (!cancelled) setScanResult(result);
      })
      .catch((err) => {
        if (!cancelled) setScanError(err?.message || 'Failed to scan downstream content');
      })
      .finally(() => {
        if (!cancelled) setIsScanning(false);
      });
    return () => {
      cancelled = true;
    };
  }, [allItemsByType, datasetId, isFullyLoaded, tabId, totalAvailable]);

  const schemaColumnIndex = useMemo(() => indexColumnNames(schemaColumns.map((c) => c.name)), [schemaColumns]);

  // Columns referenced by downstream content that are no longer on the dataset:
  // the broken references a direct rename leaves behind, and the prime candidates
  // for an old -> new mapping.
  const orphanCandidates = useMemo(() => {
    if (!scanResult?.byColumn) return [];
    const out = [];
    for (const [name, usages] of scanResult.byColumn.entries()) {
      // Still on the dataset, so not a broken reference.
      if (resolveColumnName(name, schemaColumnIndex)) continue;
      if (!isBrokenColumnReference(name, usages)) continue;
      out.push(name);
    }
    return out;
  }, [scanResult, schemaColumnIndex]);

  // The single source of truth for the map page: every broken column that needs a
  // decision, in one shape regardless of where the break is. View-input breaks
  // (a source column the view reads that vanished) remap against the owning
  // source's columns and can be dropped from the view; downstream breaks (a view
  // output column cards still reference) remap against the view's own columns and
  // are remap-only. Sorted alphabetically; used vs unused is shown per row.
  const brokenColumns = useMemo(() => {
    const out = [];
    for (const broken of brokenViewColumns) {
      const realOutputs = broken.outputColumns.filter((name) => resolveColumnName(name, schemaColumnIndex));
      // Downstream usages of the output column(s) this reference feeds, deduped.
      const usages = [];
      const seen = new Set();
      for (const outName of broken.outputColumns) {
        for (const usage of scanResult?.byColumn?.get(outName) || []) {
          const usageKey = `${usage.type}:${usage.id}`;
          if (seen.has(usageKey)) continue;
          seen.add(usageKey);
          usages.push(usage);
        }
      }
      const dropSafe = realOutputs.length === 0 || usages.length === 0;
      out.push({
        candidates: broken.candidates || [],
        key: `view:${broken.sourceId}:${broken.column}`,
        kind: 'view',
        name: broken.column,
        // Two conditions, and only the first is shared with Migrate Content: the
        // view has to use the column purely as a selected one (`dropOutputs`, the
        // same gate the executor re-applies), AND the output it feeds has to be
        // unused, which only this view can check because the outputs in question
        // are the open dataset's own columns and its downstream was just scanned.
        offerDrop: broken.dropOutputs.length > 0 && dropSafe,
        outputColumns: broken.outputColumns,
        sourceId: broken.sourceId,
        sourceName: broken.sourceName,
        usageCount: usages.length,
        usages
      });
    }
    for (const name of orphanCandidates) {
      const allUsages = scanResult?.byColumn?.get(name) || [];
      const usages = allUsages.filter((u) => !excludedIds.has(leafSelectionId(u.type, u.id)));
      out.push({
        allUsages,
        candidates: schemaColumns,
        key: `downstream:${name}`,
        kind: 'downstream',
        name,
        // The shared rule Migrate Content applies to its column rows
        // (`isColumnDroppable`). Re-derived on every render, so a stale choice
        // can't survive a change in what uses the column.
        offerDrop: isColumnDroppable(usages, cardsById),
        usageCount: usages.length,
        usages
      });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }, [brokenViewColumns, cardsById, excludedIds, orphanCandidates, schemaColumnIndex, schemaColumns, scanResult]);

  // A downstream column whose every user is excluded has nothing left to rewrite.
  // View-input rows always stay, since they repair the view itself.
  const visibleColumns = useMemo(
    () => brokenColumns.filter((row) => row.kind !== 'downstream' || row.allUsages.length === 0 || row.usages.length > 0),
    [brokenColumns]
  );

  // The broken columns grouped by the dataset they belong to, so the source name
  // is stated once as a section header instead of on every row. A view-input
  // break belongs to its source dataset; a downstream orphan is one of the open
  // object's own (removed) columns, so it groups under the open object.
  const sections = useMemo(() => {
    const byKey = new Map();
    for (const row of visibleColumns) {
      const key = row.kind === 'view' ? row.sourceId : datasetId;
      const name = row.kind === 'view' ? row.sourceName : datasetName;
      if (!byKey.has(key)) byKey.set(key, { id: key, name, rows: [] });
      byKey.get(key).rows.push(row);
    }
    // Rows stay alphabetical within each section (brokenColumns is pre-sorted);
    // order the sections by name for a stable grouping.
    return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [datasetId, datasetName, visibleColumns]);

  // The downstream scan has produced its verdict: either there was nothing to
  // scan, it finished, or it errored. Used to hold off seeding drop-vs-remap
  // defaults (and the bail) until downstream usage is known.
  const scanSettled = totalAvailable === 0 || scanResult != null || Boolean(scanError);
  const detectionSettled = !isLoading && loadedCount === REMAP_TYPES.length && scanSettled && (!isView || viewDetectionDone);

  // Seed each broken column's default choice once detection has settled: an
  // unused, droppable view column defaults to Drop; anything else defaults to
  // its nearest-named replacement, else Leave unmapped. The user can override.
  useEffect(() => {
    if (seededChoices || !detectionSettled || brokenColumns.length === 0) return;
    setSeededChoices(true);
    const initial = {};
    for (const row of brokenColumns) {
      if (row.kind !== 'view') {
        // Downstream orphans: no smart default; the user picks a view column.
        initial[row.key] = UNMAPPED;
      } else if (row.offerDrop) {
        // An unused, droppable view column: recommend dropping it.
        initial[row.key] = DROP;
      } else {
        // A still-needed view column: pre-pick its nearest-named source column.
        initial[row.key] = suggestReplacement(row.name, row.candidates) || UNMAPPED;
      }
    }
    setColumnChoices(initial);
  }, [brokenColumns, detectionSettled, seededChoices]);

  // Nothing to do: detection settled and no broken column surfaced. Bail back to
  // the default view with a note rather than painting an empty list.
  const bailedRef = useRef(false);
  const nothingToDo = detectionSettled && !isTransferring && brokenColumns.length === 0;
  const holdContent = useViewReady(!isLoading && !nothingToDo);
  useEffect(() => {
    if (bailedRef.current || !nothingToDo) return;
    bailedRef.current = true;
    onStatusUpdate?.('Nothing to Remap', `No broken column references found on **${datasetName}**.`, 'warning');
    onBackToDefault?.();
  }, [datasetName, nothingToDo, onBackToDefault, onStatusUpdate]);

  // Old -> new map for the DOWNSTREAM rows the user has pointed at a real column.
  // Drives which downstream content is affected (and, on page 2, rewritten).
  const columnMap = useMemo(() => {
    const map = {};
    for (const row of brokenColumns) {
      if (row.kind !== 'downstream') continue;
      const choice = columnChoices[row.key];
      if (choice && choice !== UNMAPPED && choice !== DROP && choice !== row.name) map[row.name] = choice;
    }
    return map;
  }, [brokenColumns, columnChoices]);

  // The downstream columns the user chose to drop rather than remap: removed from
  // every selected card that lists them, and from the output of every selected
  // view that only selects them. Filtered by `offerDrop` so a choice made before
  // the usage set changed can't reach content the drop would break.
  const downstreamDrops = useMemo(() => {
    const names = [];
    for (const row of brokenColumns) {
      if (row.kind !== 'downstream' || !row.offerDrop) continue;
      if (columnChoices[row.key] === DROP) names.push(row.name);
    }
    return names;
  }, [brokenColumns, columnChoices]);

  // The view self-repair the user has resolved: drops and remaps both named by
  // the SOURCE column they act on (the repair groups them per source), plus each
  // touched source's column types for the rewriter's type propagation. `count`
  // drives the confirm-dialog copy.
  const viewActions = useMemo(() => {
    const remaps = [];
    const drops = [];
    const sourceTypes = {};
    let count = 0;
    for (const row of brokenColumns) {
      if (row.kind !== 'view') continue;
      const choice = columnChoices[row.key];
      if (!choice || choice === UNMAPPED) continue;
      if (choice === DROP) {
        if (!row.offerDrop) continue;
        drops.push({ column: row.name, sourceId: row.sourceId });
        count++;
      } else if (choice !== row.name) {
        remaps.push({ column: row.name, replacement: choice, sourceId: row.sourceId });
        if (!sourceTypes[row.sourceId]) {
          sourceTypes[row.sourceId] = Object.fromEntries((row.candidates || []).map((c) => [c.name, c.type]));
        }
        count++;
      }
    }
    return { count, drops, remaps, sourceTypes };
  }, [brokenColumns, columnChoices]);

  const hasViewWork = viewActions.count > 0;

  // Downstream items that reference one of the resolved old columns (remapped or
  // dropped), by type, with the full loaded record (carrying the card urn for
  // drills). Deduped by id across columns. This is exactly what a remap will
  // rewrite.
  const affectedByType = useMemo(() => {
    const acc = { apps: [], beastModes: [], cards: [], dataflows: [], datasets: [] };
    if (!scanResult?.byColumn) return acc;
    const itemsById = {};
    for (const t of REMAP_TYPES) {
      itemsById[t.key] = new Map(allItemsByType[t.key].map((i) => [String(i.id), i]));
    }
    const seen = { apps: new Set(), beastModes: new Set(), cards: new Set(), dataflows: new Set(), datasets: new Set() };
    for (const oldName of [...Object.keys(columnMap), ...downstreamDrops]) {
      for (const usage of scanResult.byColumn.get(oldName) || []) {
        const { id, type } = usage;
        if (!acc[type] || seen[type].has(String(id))) continue;
        seen[type].add(String(id));
        acc[type].push(itemsById[type]?.get(String(id)) || { id, name: usage.name });
      }
    }
    return acc;
  }, [allItemsByType, columnMap, downstreamDrops, scanResult]);

  const affectedLeafIds = useMemo(() => {
    const ids = new Set();
    for (const t of REMAP_TYPES) {
      for (const item of affectedByType[t.key]) ids.add(leafSelectionId(t.key, item.id));
    }
    return ids;
  }, [affectedByType]);

  const selectedIds = useMemo(() => {
    const ids = new Set();
    for (const t of REMAP_TYPES) {
      const leaves = affectedByType[t.key].map((item) => leafSelectionId(t.key, item.id));
      const kept = leaves.filter((id) => !excludedIds.has(id));
      for (const id of kept) ids.add(id);
      if (leaves.length > 0 && kept.length === leaves.length) ids.add(t.key);
    }
    return ids;
  }, [affectedByType, excludedIds]);

  const selectedItemsByType = useMemo(() => {
    const acc = { apps: [], beastModes: [], cards: [], dataflows: [], datasets: [] };
    for (const t of REMAP_TYPES) {
      for (const item of affectedByType[t.key]) {
        if (selectedIds.has(leafSelectionId(t.key, item.id))) acc[t.key].push(item);
      }
    }
    return acc;
  }, [affectedByType, selectedIds]);

  const totalSelected = useMemo(
    () => REMAP_TYPES.reduce((sum, t) => sum + selectedItemsByType[t.key].length, 0),
    [selectedItemsByType]
  );

  // Pro-code apps whose column renames would collapse two or more aliases onto
  // the same column, blanking those fields (the app reads each column once).
  const appColumnCollisions = useMemo(() => {
    const out = [];
    for (const app of selectedItemsByType.apps || []) {
      const collisions = findAppColumnCollisions(app.fieldGroups, columnMap);
      if (collisions.length > 0) out.push({ collisions, id: app.id, name: app.name || String(app.id) });
    }
    return out;
  }, [columnMap, selectedItemsByType]);

  // Always render a group per type, even at zero affected items, so the four
  // categories stay visible as a consistent rundown (matching the Migrate
  // Content list). Empty groups aren't selectable or expandable.
  const dataListItems = useMemo(() => {
    return REMAP_TYPES.map((t) => {
      const items = affectedByType[t.key];
      const xfer = transferStatus[t.key];
      const leaves = items.map(
        (item) =>
          new DataListItem({
            id: leafSelectionId(t.key, item.id),
            label: item.name || String(item.id),
            originalId: item.id,
            typeId: TYPE_KEY_TO_DOMO_TYPE[t.key],
            url: buildObjectUrl(t.key, item, origin)
          })
      );
      return new DataListItem({
        children: leaves,
        count: xfer?.count ?? items.length,
        error: xfer?.error || null,
        errorDetail: xfer?.errorDetail || null,
        id: t.key,
        isVirtualParent: true,
        label: typeGroupLabel(t.key),
        status: xfer?.status ?? 'loaded',
        typeId: TYPE_KEY_TO_DOMO_TYPE[t.key]
      });
    });
  }, [affectedByType, origin, transferStatus]);

  // Decide which type groups start expanded. When only one category has any
  // affected content, expand it outright (however many items it holds) so the
  // sole non-empty group isn't left collapsed behind a click. Otherwise expand
  // just the groups holding a single item, so a lone entry is visible while
  // multi-item groups stay collapsed.
  const defaultExpandedGroupIds = useMemo(() => {
    const groupsWithChildren = dataListItems.filter((group) => group.children?.length > 0);
    if (groupsWithChildren.length === 1) return [groupsWithChildren[0].id];
    return groupsWithChildren.filter((group) => group.children.length === 1).map((group) => group.id);
  }, [dataListItems]);

  const isSelectable = useCallback((item) => (item.isVirtualParent ? item.children?.length > 0 : true), []);

  const handleSelectionChange = useCallback(
    (incoming) => {
      const prev = selectedIds;
      const added = [...incoming].filter((id) => !prev.has(id));
      const removed = [...prev].filter((id) => !incoming.has(id));
      const next = new Set(incoming);

      const propagateParent = (typeKey, isAdding) => {
        for (const item of affectedByType[typeKey] || []) {
          const leafId = leafSelectionId(typeKey, item.id);
          if (isAdding) next.add(leafId);
          else next.delete(leafId);
        }
      };
      const reconcileLeafParent = (typeKey) => {
        const items = affectedByType[typeKey] || [];
        if (items.length === 0) return;
        const allSelected = items.every((item) => next.has(leafSelectionId(typeKey, item.id)));
        if (allSelected) next.add(typeKey);
        else next.delete(typeKey);
      };

      for (const id of added) if (isParentKey(id)) propagateParent(id, true);
      for (const id of removed) if (isParentKey(id)) propagateParent(id, false);
      const touched = new Set();
      for (const id of [...added, ...removed]) {
        const typeKey = parseLeafTypeKey(id);
        if (typeKey) touched.add(typeKey);
      }
      for (const typeKey of touched) reconcileLeafParent(typeKey);

      setExcludedIds((prevExcluded) => {
        const nextExcluded = new Set(prevExcluded);
        for (const t of REMAP_TYPES) {
          for (const item of affectedByType[t.key]) {
            const leafId = leafSelectionId(t.key, item.id);
            if (next.has(leafId)) nextExcluded.delete(leafId);
            else nextExcluded.add(leafId);
          }
        }
        return nextExcluded;
      });
    },
    [affectedByType, selectedIds]
  );

  const applySelectionDelta = useCallback(({ add = [], remove = [] }) => {
    setExcludedIds((prev) => {
      const next = new Set(prev);
      for (const id of add) next.delete(id);
      for (const id of remove) next.add(id);
      return next;
    });
  }, []);
  const excludeItems = useCallback((ids) => applySelectionDelta({ remove: ids }), [applySelectionDelta]);
  const isIncluded = useCallback((id) => !excludedIds.has(id), [excludedIds]);

  const setChoice = useCallback((key, choice) => {
    setColumnChoices((prev) => ({ ...prev, [key]: choice == null ? UNMAPPED : choice }));
    // A hand edit; from here Auto Map confirms before overwriting the user's work.
    setChoicesDirty(true);
  }, []);

  // Fill every broken column with its nearest-named match in one pass. Reuses the
  // same fuzzy matcher that seeds view-input rows on load, but runs on downstream
  // rename rows too (the seed deliberately leaves those unmapped). An unused,
  // droppable view column keeps the recommended Drop. Overwrites all choices.
  const runAutoMap = useCallback(() => {
    const next = {};
    for (const row of brokenColumns) {
      if (row.kind === 'view' && row.offerDrop) {
        next[row.key] = DROP;
      } else {
        next[row.key] = suggestReplacement(row.name, row.candidates) || UNMAPPED;
      }
    }
    setColumnChoices(next);
    setChoicesDirty(false);
  }, [brokenColumns]);

  // Wrap the (synchronous) remap in a brief spinner -> checkmark -> idle flash so
  // the user sees it ran. Timers are tracked so they're cleared on unmount.
  const runAutoMapWithFeedback = useCallback(() => {
    autoMapTimersRef.current.forEach(clearTimeout);
    autoMapTimersRef.current = [];
    setAutoMapStatus('mapping');
    const mapTimer = setTimeout(() => {
      runAutoMap();
      if (!mountedRef.current) return;
      setAutoMapStatus('done');
      const resetTimer = setTimeout(() => {
        if (mountedRef.current) setAutoMapStatus('idle');
      }, 1500);
      autoMapTimersRef.current.push(resetTimer);
    }, 350);
    autoMapTimersRef.current.push(mapTimer);
  }, [runAutoMap]);

  // Confirm before overwriting only when the user has mapped something by hand;
  // otherwise the current choices are just our own suggestions, safe to replace.
  const handleAutoMapClick = useCallback(() => {
    if (choicesDirty) setAutoMapConfirmOpen(true);
    else runAutoMapWithFeedback();
  }, [choicesDirty, runAutoMapWithFeedback]);

  const sqlDataflowWarnings = useMemo(
    () => (scanResult?.dataflowSqlWarnings || []).filter((w) => !excludedIds.has(leafSelectionId('dataflows', w.id))),
    [excludedIds, scanResult]
  );
  const viewFusionWarnings = useMemo(
    () => (scanResult?.viewFusionWarnings || []).filter((w) => !excludedIds.has(leafSelectionId('datasets', w.id))),
    [excludedIds, scanResult]
  );
  const includedDataflowCollisions = useMemo(() => {
    const out = new Map();
    for (const [name, collisions] of scanResult?.dataflowCollisions || []) {
      const included = collisions.filter((c) => !excludedIds.has(leafSelectionId('dataflows', c.dataflowId)));
      if (included.length > 0) out.set(name, included);
    }
    return out;
  }, [excludedIds, scanResult]);

  const handleRemap = useCallback(async () => {
    setConfirmOpen(false);
    const selectedItems = selectedItemsByType;
    const targetColumnTypes = {};
    for (const col of schemaColumns) if (col?.name && col?.type) targetColumnTypes[col.name] = col.type;

    const hasDownstreamWork = REMAP_TYPES.some((t) => selectedItems[t.key].length > 0);
    const { drops, remaps, sourceTypes } = viewActions;
    const willRepair = drops.length > 0 || remaps.length > 0;

    const initialStatus = {};
    for (const t of REMAP_TYPES) {
      if (selectedItems[t.key].length > 0)
        initialStatus[t.key] = { count: selectedItems[t.key].length, status: 'transferring' };
    }
    setTransferStatus(initialStatus);
    setIsTransferring(true);

    try {
      // Repair the open view itself FIRST, so any subsequent downstream remap
      // reads the already-fixed view.
      let repairResult = null;
      if (willRepair) {
        repairResult = await repairViewColumns({
          drops,
          remaps,
          sourceTypes,
          tabId,
          viewDefinition,
          viewId: datasetId
        });
      }

      const transferResults = hasDownstreamWork
        ? await remapDatasetColumns({
            columnMap,
            datasetId,
            datasetName,
            definitionsByItemKey: scanResult?.byItem || new Map(),
            droppedColumns: downstreamDrops,
            onProgress: ({ count, result, status, typeKey }) => {
              if (!mountedRef.current) return;
              setTransferStatus((prevStatus) => {
                const nextStatus = { ...prevStatus };
                if (status === 'transferring') {
                  nextStatus[typeKey] = { count, status: 'transferring' };
                } else if (status === 'done') {
                  const failed = result?.failed ?? 0;
                  const succeeded = result?.succeeded ?? 0;
                  nextStatus[typeKey] = {
                    count: count ?? succeeded + failed,
                    error: failed > 0 ? formatErrors(result) : null,
                    errorDetail: failed > 0 ? (result?.errors ?? null) : null,
                    failed,
                    status: failed > 0 ? 'failed' : 'transferred',
                    succeeded
                  };
                }
                return nextStatus;
              });
            },
            selectedItems,
            tabId,
            targetColumnTypes
          })
        : new Map();

      let totalSucceeded = 0;
      let totalFailed = 0;
      let totalManualReview = 0;
      for (const [, r] of transferResults) {
        totalSucceeded += r.succeeded || 0;
        totalFailed += r.failed || 0;
        totalManualReview += r.manualReview?.length || 0;
      }

      const repairFailed = repairResult?.failed || 0;
      const repairSucceeded = repairResult ? (repairResult.dropped || 0) + (repairResult.remapped || 0) : 0;
      totalFailed += repairFailed;

      if (totalSucceeded > 0 || repairSucceeded > 0) await reloadDatasetCardsTab(tabId, datasetId);

      const reviewNote =
        totalManualReview > 0
          ? ` ${totalManualReview} SQL dataflow${totalManualReview !== 1 ? 's' : ''} flagged for manual review.`
          : '';
      const repairErrorNote = repairResult?.errors?.length ? ` ${repairResult.errors[0].error}` : '';

      if (totalFailed > 0) {
        const parts = [];
        if (hasDownstreamWork) parts.push(`**${totalSucceeded}** updated`);
        if (repairSucceeded > 0)
          parts.push(`**${repairSucceeded}** view column${repairSucceeded === 1 ? '' : 's'} repaired`);
        parts.push(`**${totalFailed}** failed`);
        showStatus('Partially Complete', `${parts.join(', ')}.${repairErrorNote}${reviewNote}`, 'warning', 8000);
      } else {
        const summary = hasDownstreamWork
          ? `Updated **${totalSucceeded}** item${totalSucceeded !== 1 ? 's' : ''}.${
              repairSucceeded > 0 ? ` Repaired **${repairSucceeded}** view column${repairSucceeded === 1 ? '' : 's'}.` : ''
            }`
          : `Repaired **${repairSucceeded}** view column${repairSucceeded === 1 ? '' : 's'}.`;
        showStatus(
          hasDownstreamWork ? 'Remap Complete' : 'View Repaired',
          `${summary}${reviewNote}`,
          totalManualReview > 0 ? 'warning' : 'success',
          totalManualReview > 0 ? 9000 : 7000
        );
        onBackToDefault?.();
      }
    } catch (err) {
      showStatus('Remap Failed', err.message || 'An error occurred.', 'danger', 7000);
      if (mountedRef.current) {
        setTransferStatus((prevStatus) => {
          const nextStatus = { ...prevStatus };
          for (const key of Object.keys(nextStatus)) {
            if (nextStatus[key].status === 'transferring') {
              nextStatus[key] = { ...nextStatus[key], error: err.message || 'Remap failed', status: 'failed' };
            }
          }
          return nextStatus;
        });
      }
    } finally {
      if (mountedRef.current) setIsTransferring(false);
    }
  }, [
    columnMap,
    datasetId,
    datasetName,
    downstreamDrops,
    onBackToDefault,
    scanResult,
    schemaColumns,
    selectedItemsByType,
    showStatus,
    tabId,
    viewActions,
    viewDefinition
  ]);

  if (isLoading || nothingToDo || holdContent) {
    return (
      <Card className='flex h-full w-full items-center justify-center'>
        <Card.Content className='flex flex-col items-center gap-2 py-8'>
          <Spinner size='lg' />
          <p className='text-sm text-muted'>Loading...</p>
        </Card.Content>
      </Card>
    );
  }

  const mappedCount = Object.keys(columnMap).length;
  // Renames plus drops: either resolves a broken column, so either is enough to
  // move on to picking the content to rewrite.
  const resolvedCount = mappedCount + downstreamDrops.length;
  const totalAffected = affectedLeafIds.size;
  const canAdvance = resolvedCount > 0 && totalAffected > 0 && !isScanning && !isTransferring;
  // Page 2 can apply when downstream content is selected, or when only a view
  // repair remains (e.g. the user deselected every downstream item).
  const canApply = ((resolvedCount > 0 && totalSelected > 0) || hasViewWork) && !isTransferring && !isScanning;
  // A view with self-repairs but no downstream mapping applies straight from the
  // map page (there's no downstream content to select on page 2).
  const canApplyView = hasViewWork && !isScanning && !isDetectingView && !isTransferring;
  const isBusy = isScanning || isDetectingView;
  // Whether any row offers Drop at all, so the helper copy only mentions dropping
  // when it's actually on the table (an unused view column, or a column used only
  // by content the drop leaves intact).
  const canDropAny = visibleColumns.some((row) => row.offerDrop);
  const usagesRow = brokenColumns.find((row) => row.key === usagesTarget.key) || null;
  // What the downstream rewrite does to the selected content, phrased to match
  // the choices actually made: renames, drops, or both.
  const downstreamEffect =
    mappedCount > 0 && downstreamDrops.length > 0
      ? ' to use the new column names and remove the dropped ones'
      : downstreamDrops.length > 0
        ? ` to remove the dropped column${downstreamDrops.length === 1 ? '' : 's'}`
        : ` to use the new column name${mappedCount === 1 ? '' : 's'}`;

  // Shared confirm dialog, rendered on both pages. Its copy adapts: the map page
  // opens it only for a view-repair-only run (no downstream selection), while the
  // select page opens it for a downstream rewrite that may also repair the view.
  const confirmDialog = (
    <AlertDialog
      isOpen={confirmOpen}
      onOpenChange={(open) => {
        if (!open) setConfirmOpen(false);
      }}
    >
      <AlertDialog.Backdrop>
        <AlertDialog.Container className='p-1'>
          <AlertDialog.Dialog className='p-2 pt-3'>
            <div className='absolute top-0 left-0 h-1.25 w-full bg-warning' />
            <AlertDialog.CloseTrigger className='absolute top-3 right-2' variant='ghost'>
              <IconX />
            </AlertDialog.CloseTrigger>
            <AlertDialog.Header>
              <AlertDialog.Heading className='flex items-center gap-2'>
                <IconExclamationTriangle className='text-warning' />
                {totalSelected > 0 ? 'Remap columns' : 'Repair this view'}
              </AlertDialog.Heading>
            </AlertDialog.Header>
            <AlertDialog.Body className='text-sm'>
              <p>
                {totalSelected > 0 && (
                  <>
                    This rewrites <strong>{totalSelected}</strong> downstream item{totalSelected === 1 ? '' : 's'}
                    {hasViewWork ? ' and repairs this view' : downstreamEffect}.{' '}
                  </>
                )}
                {totalSelected === 0 && hasViewWork && (
                  <>
                    This edits this view's definition to repair <strong>{viewActions.count}</strong> broken column
                    {viewActions.count === 1 ? '' : 's'}.{' '}
                  </>
                )}
                It saves changes to live content and cannot be undone.
              </p>
            </AlertDialog.Body>
            <AlertDialog.Footer>
              <Button size='sm' slot='close' variant='tertiary'>
                Cancel
              </Button>
              <Button
                className='bg-warning text-warning-foreground hover:bg-warning-hover'
                size='sm'
                variant='primary'
                onPress={handleRemap}
              >
                Confirm
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Dialog>
        </AlertDialog.Container>
      </AlertDialog.Backdrop>
    </AlertDialog>
  );

  // Overwrite guard for Auto Map, opened by handleAutoMapClick only once the user
  // has mapped something by hand (choicesDirty). Lives on the map page.
  const autoMapConfirmDialog = (
    <AlertDialog
      isOpen={autoMapConfirmOpen}
      onOpenChange={(open) => {
        if (!open) setAutoMapConfirmOpen(false);
      }}
    >
      <AlertDialog.Backdrop>
        <AlertDialog.Container className='p-1'>
          <AlertDialog.Dialog className='p-2 pt-3'>
            <div className='absolute top-0 left-0 h-1.25 w-full bg-warning' />
            <AlertDialog.CloseTrigger className='absolute top-3 right-2' variant='ghost'>
              <IconX />
            </AlertDialog.CloseTrigger>
            <AlertDialog.Header>
              <AlertDialog.Heading className='flex items-center gap-2'>
                <IconExclamationTriangle className='text-warning' />
                Overwrite existing mappings?
              </AlertDialog.Heading>
            </AlertDialog.Header>
            <AlertDialog.Body className='text-sm'>
              <p>
                Auto Map replaces every column's mapping with its closest match and leaves columns it can't match unmapped.
                Mappings you've set manually will be overwritten.
              </p>
            </AlertDialog.Body>
            <AlertDialog.Footer>
              <Button size='sm' slot='close' variant='tertiary'>
                Cancel
              </Button>
              <Button
                size='sm'
                variant='primary'
                onPress={() => {
                  runAutoMapWithFeedback();
                  setAutoMapConfirmOpen(false);
                }}
              >
                <IconWand />
                Auto Map
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Dialog>
        </AlertDialog.Container>
      </AlertDialog.Backdrop>
    </AlertDialog>
  );

  // Page 1: choose a replacement (or drop) per broken column. The footer advances
  // to the content-selection page when a downstream remap is set, or applies a
  // view-only repair directly.
  if (page === 'map') {
    // Reload re-targets at the user's current object; refresh re-runs the
    // downstream fetch + scan in place. Built from the shared helpers so they
    // match every other view's header exactly.
    const headerActions = [
      buildReloadAction({
        currentContext,
        objectId: datasetId,
        objectType: 'DATA_SOURCE',
        onStatusUpdate,
        viewType: 'remapColumns'
      }),
      buildRefreshAction({ isRefreshing: loadingCount > 0, onRefresh: refresh })
    ];
    return (
      <>
        <Card className='flex min-h-0 w-full flex-1 flex-col gap-0 p-2'>
          <ViewHeader
            beta
            actions={headerActions}
            feature='Remap Columns of'
            featureIcon={<IconColumnEdit />}
            subject={datasetName}
            subjectTypeId='DATA_SOURCE'
            onClose={onBackToDefault}
          />
          <Separator className='mt-1.5' />
          <ScrollShadow hideScrollBar className='min-h-0 flex-1 overflow-y-auto' offset={5} orientation='vertical'>
            <Card.Content className='flex flex-col gap-3 py-2'>
              {isBusy && (
                <div className='flex items-center gap-2 text-xs text-muted'>
                  <Spinner size='sm' />
                  <span>{isDetectingView ? 'Checking this view for broken columns…' : 'Scanning downstream content…'}</span>
                </div>
              )}
              {scanError && (
                <Alert className='w-full' status='danger' variant='transparent'>
                  <Alert.Content>
                    <Alert.Title className='flex items-center gap-1'>
                      <AlertStatusIcon />
                      Scan Failed
                    </Alert.Title>
                    <Alert.Description>{scanError}</Alert.Description>
                  </Alert.Content>
                </Alert>
              )}

              {visibleColumns.length > 0 && (
                <>
                  <div className='flex items-center justify-between gap-2'>
                    <Label className='text-sm font-medium'>Column Mapping</Label>
                    <Tooltip>
                      <Button
                        isDisabled={isBusy}
                        isPending={autoMapStatus === 'mapping'}
                        size='sm'
                        variant='secondary'
                        onPress={handleAutoMapClick}
                      >
                        {autoMapStatus === 'mapping' ? (
                          <Spinner color='currentColor' size='sm' />
                        ) : autoMapStatus === 'done' ? (
                          <IconCheck className='text-success' />
                        ) : (
                          <IconWand />
                        )}
                        {autoMapStatus === 'mapping' ? 'Mapping…' : autoMapStatus === 'done' ? 'Mapped' : 'Auto Map'}
                      </Button>
                      <Tooltip.Content className='max-w-80 text-wrap'>
                        Fills each column with its closest match by name. Columns with no clear match are left unmapped.
                        Review before applying.
                      </Tooltip.Content>
                    </Tooltip>
                  </div>
                  <p className='text-xs text-muted'>
                    <strong>{visibleColumns.length}</strong> column{visibleColumns.length === 1 ? '' : 's'}{' '}
                    {visibleColumns.length === 1 ? 'is' : 'are'} referenced but no longer available. Point each at a valid
                    column{canDropAny ? ', or drop the ones you no longer need' : ''}.
                  </p>
                  {sections.map((section) => {
                    const sectionUrl = buildObjectUrl('datasets', { id: section.id, name: section.name }, origin);
                    return (
                      <div className='flex flex-col' key={section.id}>
                        <div className='flex items-center gap-1.5 pb-0.5'>
                          <ObjectTypeIcon className='size-3.5 shrink-0 text-muted' typeId='DATA_SOURCE' />
                          {sectionUrl ? (
                            <Link
                              className='truncate text-xs font-semibold text-current no-underline decoration-accent underline-offset-2 hover:text-accent hover:underline'
                              href={sectionUrl}
                              target='_blank'
                              title={section.name}
                            >
                              {section.name}
                            </Link>
                          ) : (
                            <span className='truncate text-xs font-semibold' title={section.name}>
                              {section.name}
                            </span>
                          )}
                        </div>
                        <div className='flex flex-col divide-y divide-border'>
                          {section.rows.map((row) => (
                            <BrokenColumnRow
                              collisions={row.kind === 'downstream' ? includedDataflowCollisions.get(row.name) : null}
                              isSelectionDisabled={isTransferring}
                              key={row.key}
                              origin={origin}
                              row={row}
                              value={columnChoices[row.key] ?? UNMAPPED}
                              onChange={setChoice}
                              onExclude={excludeItems}
                              onOpenCollisions={() => setCollisionTarget({ isOpen: true, name: row.name })}
                              onOpenUsages={() => setUsagesTarget({ isOpen: true, key: row.key })}
                            />
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </>
              )}

              {(sqlDataflowWarnings.length > 0 || viewFusionWarnings.length > 0) && (
                <Alert className='w-full' status='warning' variant='transparent'>
                  <Alert.Content>
                    <Alert.Title className='flex items-center gap-1'>
                      <AlertStatusIcon />
                      Some Content Needs Manual Review
                    </Alert.Title>
                    <Alert.Description>
                      {sqlDataflowWarnings.length > 0 &&
                        `${sqlDataflowWarnings.length} SQL dataflow${sqlDataflowWarnings.length === 1 ? '' : 's'} can't be rewritten automatically. `}
                      {viewFusionWarnings.length > 0 &&
                        `${viewFusionWarnings.length} fusion view${viewFusionWarnings.length === 1 ? '' : 's'} use the column in a computed expression. `}
                      Review these by hand after applying.
                    </Alert.Description>
                    <div className='flex flex-wrap gap-2'>
                      <ExcludeButton
                        ids={sqlDataflowWarnings.map((w) => leafSelectionId('dataflows', w.id))}
                        isDisabled={isTransferring}
                        label={sqlDataflowWarnings.length === 1 ? 'Exclude This SQL DataFlow' : 'Exclude These SQL DataFlows'}
                        onExclude={excludeItems}
                      />
                      <ExcludeButton
                        ids={viewFusionWarnings.map((w) => leafSelectionId('datasets', w.id))}
                        isDisabled={isTransferring}
                        label={viewFusionWarnings.length === 1 ? 'Exclude This Fusion View' : 'Exclude These Fusion Views'}
                        onExclude={excludeItems}
                      />
                    </div>
                  </Alert.Content>
                </Alert>
              )}

              {appColumnCollisions.length > 0 && (
                <Alert className='w-full' status='warning' variant='transparent'>
                  <Alert.Content>
                    <Alert.Title className='flex items-center gap-1'>
                      <AlertStatusIcon />
                      {appColumnCollisions.length === 1
                        ? '1 Pro-Code App Would Lose Fields'
                        : `${appColumnCollisions.length} Pro-Code Apps Would Lose Fields`}
                    </Alert.Title>
                    <Alert.Description>
                      {appColumnCollisions.map((a) => a.name).join(', ')}{' '}
                      {appColumnCollisions.length === 1 ? 'renames' : 'rename'} two or more fields to the same column (
                      {appColumnCollisions.flatMap((a) => a.collisions.map((c) => c.columnName)).join(', ')}). The app reads
                      each column only once, so only one of those fields keeps its data and the rest show up blank.
                    </Alert.Description>
                    <ExcludeButton
                      ids={appColumnCollisions.map((a) => leafSelectionId('apps', a.id))}
                      isDisabled={isTransferring}
                      label={appColumnCollisions.length === 1 ? 'Exclude This Pro-Code App' : 'Exclude These Pro-Code Apps'}
                      onExclude={excludeItems}
                    />
                  </Alert.Content>
                </Alert>
              )}
            </Card.Content>
          </ScrollShadow>
          <Separator className='mt-1.5' />
          <Card.Footer className='pt-2'>
            {canAdvance ? (
              <Button fullWidth size='sm' variant='primary' onPress={() => setPage('select')}>
                Next
                <IconArrowRight />
              </Button>
            ) : hasViewWork ? (
              <Button
                fullWidth
                isDisabled={!canApplyView}
                isPending={isTransferring}
                size='sm'
                variant='primary'
                onPress={() => setConfirmOpen(true)}
              >
                {isTransferring ? 'Repairing…' : 'Repair this view'}
              </Button>
            ) : (
              <Button fullWidth isDisabled size='sm' variant='primary'>
                Next
                <IconArrowRight />
              </Button>
            )}
          </Card.Footer>
        </Card>
        {confirmDialog}
        {autoMapConfirmDialog}
        <ColumnUsagesModal
          cardsById={cardsById}
          columnName={usagesRow?.name}
          isOpen={usagesTarget.isOpen}
          isSelected={isIncluded}
          isSelectionDisabled={isTransferring}
          items={usagesRow?.allUsages || usagesRow?.usages}
          origin={origin}
          total={totalAvailable}
          totalLabel='downstream item'
          onOpenChange={(open) => setUsagesTarget((prev) => ({ ...prev, isOpen: open }))}
          onToggleItems={usagesRow?.kind === 'downstream' ? applySelectionDelta : undefined}
        />
        <DataflowCollisionModal
          collisions={scanResult?.dataflowCollisions?.get(collisionTarget.name) || []}
          columnName={collisionTarget.name}
          isOpen={collisionTarget.isOpen}
          isSelected={isIncluded}
          isSelectionDisabled={isTransferring}
          origin={origin}
          onOpenChange={(open) => setCollisionTarget((prev) => ({ ...prev, isOpen: open }))}
          onToggleItems={applySelectionDelta}
        />
      </>
    );
  }

  // Page 2: pick which affected content to rewrite, then apply. The full-page
  // DataList owns its header and footer; live per-type progress rides on the
  // item rows via transferStatus.
  return (
    <>
      <DataList
        allowsMultipleExpanded
        beta
        defaultExpandedIds={defaultExpandedGroupIds}
        feature='Remap Columns of'
        featureIcon={<IconColumnEdit />}
        fillHeight={true}
        isSelectable={isSelectable}
        itemActions={['copy']}
        itemLabel='item'
        items={dataListItems}
        objectId={datasetId}
        objectType='DATA_SOURCE'
        selectedIds={selectedIds}
        selectionMode={true}
        showActions={true}
        showActivityLogAll={false}
        showCounts={true}
        subject={datasetName}
        viewType='remapColumns'
        onClose={onBackToDefault}
        onSelectionChange={handleSelectionChange}
        onStatusUpdate={onStatusUpdate}
        footer={
          <div className='flex gap-2'>
            <Button isDisabled={isTransferring} size='sm' variant='tertiary' onPress={() => setPage('map')}>
              <IconArrowLeft />
              Back
            </Button>
            <Button
              fullWidth
              isDisabled={!canApply}
              isPending={isTransferring}
              size='sm'
              variant='primary'
              onPress={() => setConfirmOpen(true)}
            >
              {isTransferring
                ? 'Updating…'
                : totalSelected > 0
                  ? `Update ${totalSelected} item${totalSelected === 1 ? '' : 's'}`
                  : 'Repair this view'}
            </Button>
          </div>
        }
      />

      {confirmDialog}
    </>
  );
}

// One broken-column row: the vanished column on the left with its source (for
// view-input breaks) and downstream-usage line, and a searchable select on the
// right whose options are Leave unmapped, Drop column (only when droppable), then
// the valid target columns. Mirrors Migrate Content's ColumnMapRow.
function BrokenColumnRow({
  collisions,
  isSelectionDisabled,
  onChange,
  onExclude,
  onOpenCollisions,
  onOpenUsages,
  origin,
  row,
  value
}) {
  // Case-insensitive "contains" match for the select's local filter, so the user
  // can type to narrow a long target-column list (sources can have hundreds).
  const { contains } = useFilter({ sensitivity: 'base' });
  // Controlled search text. The option list is virtualized, so the collection
  // must BE the filtered set (a dynamic `items` array) rather than static
  // children auto-filtered by the Autocomplete.
  const [query, setQuery] = useState('');

  // What dropping this column takes out of a dataset view, in the same words
  // Migrate Content uses. Downstream rows only: on a view row the usages are
  // consumers of the OPEN view's outputs, not views the drop edits, and drop is
  // already withheld there whenever any consumer exists.
  const viewDropWarning = useMemo(
    () => (value === DROP && row.kind === 'downstream' ? describeViewOutputDrop(row.usages) : null),
    [row.kind, row.usages, value]
  );

  // Options for the virtualized picker, filtered by the search box: Leave
  // unmapped, Drop column (when offered), then the valid target columns sorted
  // alphabetically (the schema fetch returns them in physical-column order,
  // matching how Migrate Content sorts its target columns).
  const options = useMemo(() => {
    const matches = (text) => !query || contains(text, query);
    const out = [];
    if (matches('Leave unmapped')) out.push({ id: UNMAPPED, kind: 'unmapped' });
    if (row.offerDrop && matches('Drop column')) out.push({ id: DROP, kind: 'drop' });
    const sortedCandidates = [...row.candidates].sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    for (const col of sortedCandidates) {
      if (matches(col.name)) out.push({ id: col.name, kind: 'column', name: col.name, type: col.type || 'STRING' });
    }
    return out;
  }, [contains, query, row.candidates, row.offerDrop]);

  // Render one option row for the virtualized collection, by kind.
  const renderOption = (item) => {
    if (item.kind === 'unmapped') {
      return (
        <ListBox.Item id={UNMAPPED} textValue='Leave unmapped'>
          <span className='text-muted italic'>Leave unmapped</span>
          <ListBox.ItemIndicator />
        </ListBox.Item>
      );
    }
    if (item.kind === 'drop') {
      return (
        <ListBox.Item id={DROP} textValue='Drop column'>
          <span className='text-danger italic'>Drop column</span>
          <ListBox.ItemIndicator />
        </ListBox.Item>
      );
    }
    return (
      <ListBox.Item id={item.id} textValue={item.name}>
        <div className='flex min-w-0 flex-col'>
          <span className='truncate font-mono text-xs' title={item.name}>
            {item.name}
          </span>
          <span className='text-[10px] text-muted'>{item.type}</span>
        </div>
        <ListBox.ItemIndicator />
      </ListBox.Item>
    );
  };

  return (
    <div className='flex flex-col gap-1 py-1.5'>
      <DataflowCollisionAlert
        collisions={collisions}
        columnName={row.name}
        isExcludeDisabled={isSelectionDisabled}
        origin={origin}
        onExclude={onExclude}
        onOpenDetails={onOpenCollisions}
      />
      <div className='flex items-center gap-2'>
        <div className='flex min-w-0 flex-1 flex-col'>
          <span className='truncate font-mono text-xs' title={row.name}>
            {row.name}
          </span>
          <span className='flex items-center gap-1 text-[10px] text-muted'>
            {row.usageCount > 0 ? (
              <>
                <span>
                  {row.usageCount} use{row.usageCount === 1 ? '' : 's'}
                </span>
                <ColumnUsagesButton columnName={row.name} onPress={onOpenUsages} />
              </>
            ) : (
              <span>not used anywhere</span>
            )}
          </span>
        </div>
        <Autocomplete
          allowsEmptyCollection
          aria-label={`Map ${row.name} to`}
          className='w-44'
          selectionMode='single'
          value={value}
          variant='secondary'
          onChange={(key) => onChange(row.key, key)}
        >
          <Autocomplete.Trigger className='w-full'>
            <Autocomplete.Value className='flex min-w-0 flex-1 items-center gap-1'>
              {() =>
                value === UNMAPPED ? (
                  <span className='min-w-0 truncate text-muted italic'>Leave unmapped</span>
                ) : value === DROP ? (
                  <span className='min-w-0 truncate text-danger italic'>Drop column</span>
                ) : (
                  <span className='min-w-0 truncate font-mono text-xs'>{value}</span>
                )
              }
            </Autocomplete.Value>
            <Autocomplete.ClearButton />
            <Autocomplete.Indicator />
          </Autocomplete.Trigger>
          <Autocomplete.Popover className='w-fit max-w-9/10 min-w-72' placement='bottom end'>
            {/* The Autocomplete popover renders an internal dialog; give it a
                screen-reader title so it has an accessible name (React Aria warns
                when a dialog has neither a title slot nor an aria-label). Visually
                hidden, so the popover layout is unchanged. */}
            <Popover.Heading className='sr-only'>Map {row.name} to a column</Popover.Heading>
            <Autocomplete.Filter inputValue={query} onInputChange={setQuery}>
              <SearchField
                autoFocus
                aria-label={`Search columns for ${row.name}`}
                className='sticky top-0 z-10'
                name='column-search'
                variant='secondary'
              >
                <SearchField.Group>
                  <SearchField.SearchIcon />
                  <SearchField.Input placeholder='Search columns...' />
                  <SearchField.ClearButton />
                </SearchField.Group>
              </SearchField>
              {/* Virtualized so a source with hundreds of columns only renders the
                  visible rows. Heights are estimated (one-line actions vs two-line
                  columns vary) so React Aria measures and self-corrects. */}
              <Virtualizer layout={ListLayout} layoutOptions={{ estimatedRowHeight: 44 }}>
                <ListBox
                  aria-label={`Columns for ${row.name}`}
                  className='max-h-80 overflow-y-auto'
                  items={options}
                  renderEmptyState={() => <EmptyState>No columns found</EmptyState>}
                >
                  {(item) => renderOption(item)}
                </ListBox>
              </Virtualizer>
            </Autocomplete.Filter>
          </Autocomplete.Popover>
        </Autocomplete>
      </div>
      {viewDropWarning && <p className='text-xs text-warning'>{viewDropWarning}</p>}
    </div>
  );
}

// Best-effort Domo object URL for an affected content item.
function buildObjectUrl(typeKey, item, origin) {
  const domoTypeId = TYPE_KEY_TO_DOMO_TYPE[typeKey];
  if (!domoTypeId || !origin) return null;
  try {
    // Apps link to their asset-library overview, keyed by the design id, not the
    // card id every other field of the row is keyed by.
    const objectId = typeKey === 'apps' ? item.designId : item.id;
    if (!objectId) return null;
    return new DomoObject(domoTypeId, objectId, origin, { name: item.name }).url;
  } catch {
    return null;
  }
}

// Concise one-line title for the error Alert's header. The full per-item
// breakdown rides along as structured `errorDetail` (rendered as JSON in the
// Alert body), so this only has to summarize.
function formatErrors(result) {
  if (!result?.errors?.length) return null;
  const n = result.errors.length;
  return `${n} item${n === 1 ? '' : 's'} failed`;
}

function isParentKey(id) {
  return REMAP_TYPES.some((t) => t.key === id);
}

function leafSelectionId(typeKey, itemId) {
  return `${typeKey}:${itemId}`;
}

function parseLeafTypeKey(id) {
  if (typeof id !== 'string') return null;
  const idx = id.indexOf(':');
  if (idx === -1) return null;
  const candidate = id.slice(0, idx);
  return REMAP_TYPES.some((t) => t.key === candidate) ? candidate : null;
}

// The dataset's Cards tab keeps rendering the card list it loaded on navigation, so
// cards a remap just rewrote look unchanged until the tab reloads.
async function reloadDatasetCardsTab(tabId, datasetId) {
  if (!tabId || !datasetId) return;
  try {
    const { url } = await chrome.tabs.get(tabId);
    const path = (pathnameOf(url) || '').toLowerCase().replace(/\/+$/, '');
    if (!path.endsWith('/cards') || !path.includes(`/datasources/${String(datasetId).toLowerCase()}/`)) return;
    await chrome.tabs.reload(tabId);
  } catch {
    // Tab closed or navigated off Domo while the remap ran.
  }
}

function typeGroupLabel(typeKey) {
  // The pro-code app type's own name ("Custom App (Pro-Code)") doesn't pluralize
  // cleanly, so give the group its own readable plural.
  if (typeKey === 'apps') return 'Pro-Code Apps';
  const name = getObjectType(TYPE_KEY_TO_DOMO_TYPE[typeKey])?.name || typeKey;
  return `${name}s`;
}
