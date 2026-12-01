import { Button, Description, Modal, Tooltip } from '@heroui/react';
import { useCallback, useMemo } from 'react';

import { DataList } from '@/components/views/DataList';
import { DataListItem } from '@/models/DataListItem';
import { DomoObject } from '@/models/DomoObject';
import { getObjectType } from '@/models/DomoObjectType';
import { alertObjectMetadata } from '@/services/alerts';
import IconInfoCircle from '@icons/info-circle.svg?react';
import IconX from '@icons/x.svg?react';

// Canonical downstream content types, in the order their groups render. Matches
// MIGRATE_TYPES / REMAP_TYPES; kept local so this modal stays standalone.
const USAGE_TYPES = [{ key: 'alerts' }, { key: 'beastModes' }, { key: 'cards' }, { key: 'dataflows' }, { key: 'datasets' }];

const TYPE_KEY_TO_DOMO_TYPE = {
  alerts: 'ALERT',
  beastModes: 'BEAST_MODE_FORMULA',
  cards: 'CARD',
  dataflows: 'DATAFLOW_TYPE',
  datasets: 'DATA_SOURCE'
};

// Group rows are namespaced so the owning view never reads them as its own
// type-group keys, which select every item of that type.
const GROUP_ID_PREFIX = 'usage:';

// Separate from the modal so the modal can outlive the row that opened it.
export function ColumnUsagesButton({ columnName, onPress }) {
  return (
    <Tooltip delay={300}>
      <Button
        isIconOnly
        aria-label={`Show where ${columnName} is used`}
        className='size-4 min-h-0 p-0 text-muted hover:text-foreground'
        size='sm'
        variant='ghost'
        onPress={onPress}
      >
        <IconInfoCircle className='size-3.5' />
      </Button>
      <Tooltip.Content className='max-w-60'>Click to view what objects reference this column</Tooltip.Content>
    </Tooltip>
  );
}

// `onToggleItems({ add, remove })` receives `${type}:${id}` leaf ids, the ids
// both views select by. Without it the list is read-only.
export function ColumnUsagesModal({
  cardsById,
  columnName,
  getItemLock,
  isOpen,
  isSelected,
  isSelectionDisabled = false,
  items,
  onOpenChange,
  onToggleItems,
  origin,
  total,
  totalLabel = 'selected item'
}) {
  const selectable = Boolean(onToggleItems) && !isSelectionDisabled;
  const usages = useMemo(() => items || [], [items]);

  const {
    expandedIds,
    hasIndirectCards,
    indirectIds,
    items: baseItems
  } = useMemo(() => buildColumnUsageTree(usages, cardsById, origin), [cardsById, origin, usages]);

  const leavesByGroup = useMemo(() => {
    const m = new Map();
    for (const group of baseItems) m.set(group.id, collectLeaves(group.children, indirectIds));
    return m;
  }, [baseItems, indirectIds]);

  const selectedLeafIds = useMemo(() => {
    const ids = new Set();
    if (!isSelected) return ids;
    for (const leaves of leavesByGroup.values()) {
      for (const leaf of leaves) if (isSelected(leaf.id)) ids.add(leaf.id);
    }
    return ids;
  }, [isSelected, leavesByGroup]);

  const usageItems = useMemo(() => {
    if (!onToggleItems) return baseItems;
    const muteExcluded = (item) =>
      Object.assign(Object.create(Object.getPrototypeOf(item)), item, {
        children: item.children?.map(muteExcluded),
        muted: item.isVirtualParent || indirectIds.has(item.id) ? item.muted : !selectedLeafIds.has(item.id)
      });
    return baseItems.map(muteExcluded);
  }, [baseItems, indirectIds, onToggleItems, selectedLeafIds]);

  const checkboxValue = useMemo(() => {
    const value = new Set(selectedLeafIds);
    for (const [groupId, leaves] of leavesByGroup) {
      if (leaves.length > 0 && leaves.every((leaf) => selectedLeafIds.has(leaf.id))) value.add(groupId);
    }
    return value;
  }, [leavesByGroup, selectedLeafIds]);

  const handleSelectionChange = useCallback(
    (incoming) => {
      const add = new Set();
      const remove = new Set();
      for (const id of incoming) {
        if (checkboxValue.has(id)) continue;
        if (leavesByGroup.has(id)) for (const leaf of leavesByGroup.get(id)) add.add(leaf.id);
        else add.add(id);
      }
      for (const id of checkboxValue) {
        if (incoming.has(id)) continue;
        if (leavesByGroup.has(id)) for (const leaf of leavesByGroup.get(id)) remove.add(leaf.id);
        else remove.add(id);
      }
      for (const id of add) remove.delete(id);
      onToggleItems?.({ add: [...add], remove: [...remove] });
    },
    [checkboxValue, leavesByGroup, onToggleItems]
  );

  const isItemSelectable = useCallback(
    (item) => {
      if (indirectIds.has(item.id)) return false;
      if (item.isVirtualParent) return (leavesByGroup.get(item.id) || []).length > 0;
      return true;
    },
    [indirectIds, leavesByGroup]
  );

  // A group locks once every leaf under it is locked, since its toggle then has
  // nothing left to change. The view's own lock only knows its own rows.
  const getUsageLock = useCallback(
    (item) => {
      if (!getItemLock) return null;
      if (!item.isVirtualParent) return getItemLock(item);
      const leaves = leavesByGroup.get(item.id) || [];
      if (leaves.length === 0 || !leaves.every((leaf) => getItemLock(leaf)?.locked)) return null;
      return { locked: true, tooltip: 'Every item here has to migrate' };
    },
    [getItemLock, leavesByGroup]
  );

  const selectedCount = selectedLeafIds.size;
  const pluralLabel = (n) => `${totalLabel}${n === 1 ? '' : 's'}`;

  return (
    <Modal.Backdrop isOpen={isOpen} onOpenChange={onOpenChange}>
      <Modal.Container className='p-1' placement='center' scroll='outside'>
        <Modal.Dialog className='p-2 pt-3'>
          <Modal.CloseTrigger className='absolute top-2 right-2' variant='ghost'>
            <IconX />
          </Modal.CloseTrigger>
          <Modal.Header>
            <Modal.Heading className='flex min-w-0 flex-col gap-1 pr-8'>
              <span className='font-mono break-all'>{columnName}</span>
              <Description>
                {onToggleItems
                  ? `Referenced by ${usages.length} ${pluralLabel(usages.length)}, ${selectedCount} selected.`
                  : `Referenced by ${usages.length} of ${total} ${pluralLabel(total)}.`}
              </Description>
            </Modal.Heading>
          </Modal.Header>
          <Modal.Body className='flex max-h-[60vh] min-h-0 flex-col overflow-hidden text-foreground'>
            {hasIndirectCards && (
              <p className='mb-2 shrink-0 text-xs text-muted'>
                <span className='mr-1 inline-flex align-text-bottom text-accent'>
                  <IconInfoCircle className='size-3.5 shrink-0' />
                </span>
                This card doesn't use the column directly; one of its drill views does.
              </p>
            )}
            <DataList
              allowsMultipleExpanded
              fillHeight
              defaultExpandedIds={expandedIds}
              getItemLock={selectable ? getUsageLock : undefined}
              isSelectable={selectable ? isItemSelectable : undefined}
              items={usageItems}
              selectedIds={selectable ? checkboxValue : undefined}
              selectionMode={selectable}
              showActions={false}
              variant='transparent'
              onSelectionChange={selectable ? handleSelectionChange : undefined}
            />
          </Modal.Body>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}

// Groups card-type column usages so drills nest under their parent card. Uses
// the full card map to resolve each drill's parent and to name a parent that
// only appears because a drill under it uses the column (`usesColumn: false`).
// `orphanDrills` holds drills with no known parent (shouldn't happen) so none
// are dropped.
function buildCardUsageGroups(cardItems, cardsById) {
  const groups = new Map();
  for (const it of cardItems) {
    if (cardsById?.get(String(it.id))?.isDrill) continue;
    groups.set(String(it.id), { drills: [], id: it.id, name: it.name, usesColumn: true });
  }
  const orphanDrills = [];
  for (const it of cardItems) {
    const meta = cardsById?.get(String(it.id));
    if (!meta?.isDrill) continue;
    if (meta.parentId == null) {
      orphanDrills.push(it);
      continue;
    }
    const key = String(meta.parentId);
    if (!groups.has(key)) {
      // Prefer a parent that's in the list; otherwise use the name the drill
      // carries (the parent isn't migrating, so it isn't in cardsById).
      const parent = cardsById?.get(key);
      groups.set(key, {
        drills: [],
        id: meta.parentId,
        name: parent?.name || meta.parentName || `Card ${meta.parentId}`,
        usesColumn: false
      });
    }
    groups.get(key).drills.push(it);
  }
  const byName = (a, b) => (a.name || '').localeCompare(b.name || '');
  return {
    groups: [...groups.values()].map((g) => ({ ...g, drills: [...g.drills].sort(byName) })).sort(byName),
    orphanDrills: orphanDrills.sort(byName)
  };
}

// Builds the DataList tree for the column-usages modal: a virtual-parent group
// per content type, with card-type usages nested (drills under their parent
// card). A card present only because a drill under it uses the column carries a
// muted/legend marker (and stays a non-link); its id lands in `indirectIds` so
// it gets no checkbox. Also returns the ids to expand by default so the modal
// shows every usage at once.
function buildColumnUsageTree(items, cardsById, origin) {
  const expandedIds = [];
  const indirectIds = new Set();
  const drillItem = (d, parentId) =>
    new DataListItem({
      id: `cards:${d.id}`,
      label: d.name,
      originalId: d.id,
      typeId: 'DRILL_VIEW',
      url: buildDrillViewUrl({ id: d.id, name: d.name, parentId }, origin)
    });
  const treeItems = USAGE_TYPES.map((t) => {
    const typeItems = items.filter((it) => it.type === t.key);
    if (typeItems.length === 0) return null;
    let children;
    let count = typeItems.length;
    let countLabel = null;
    if (t.key === 'cards') {
      const { groups, orphanDrills } = buildCardUsageGroups(typeItems, cardsById);
      // Call out drills separately in the group count, matching the main list:
      // "{parent-card usages} + {drill usages} drills".
      const drillUsages = typeItems.filter((it) => cardsById?.get(String(it.id))?.isDrill).length;
      count = typeItems.length - drillUsages;
      if (drillUsages > 0) countLabel = `+ ${drillUsages} drill${drillUsages === 1 ? '' : 's'}`;
      children = groups.map((g) => {
        const drills = g.drills.map((d) => drillItem(d, g.id));
        if (drills.length > 0) expandedIds.push(`cards:${g.id}`);
        if (!g.usesColumn) indirectIds.add(`cards:${g.id}`);
        return new DataListItem({
          annotation: g.usesColumn ? null : "This card doesn't use the column directly; one of its drill views does.",
          children: drills.length > 0 ? drills : undefined,
          id: `cards:${g.id}`,
          label: g.name,
          muted: !g.usesColumn,
          originalId: g.id,
          typeId: TYPE_KEY_TO_DOMO_TYPE.cards,
          url: g.usesColumn ? buildObjectUrl('cards', { id: g.id, name: g.name }, origin) : null
        });
      });
      for (const d of orphanDrills) children.push(drillItem(d, cardsById?.get(String(d.id))?.parentId));
    } else {
      children = typeItems.map(
        (it) =>
          new DataListItem({
            id: `${t.key}:${it.id}`,
            label: it.name,
            originalId: it.id,
            typeId: TYPE_KEY_TO_DOMO_TYPE[t.key],
            url: buildObjectUrl(t.key, it, origin)
          })
      );
    }
    const groupId = `${GROUP_ID_PREFIX}${t.key}`;
    expandedIds.push(groupId);
    return new DataListItem({
      children,
      count,
      countLabel,
      id: groupId,
      isVirtualParent: true,
      label: typeGroupLabel(t.key),
      typeId: TYPE_KEY_TO_DOMO_TYPE[t.key]
    });
  }).filter(Boolean);
  return { expandedIds, hasIndirectCards: indirectIds.size > 0, indirectIds, items: treeItems };
}

// Drill cards open in the analyzer alongside their parent card, so the URL needs
// the parent card id the drill carries. Built as a DRILL_VIEW object so the path
// stays defined by the type registry.
function buildDrillViewUrl(item, origin) {
  if (!origin || item.parentId == null) return null;
  try {
    return new DomoObject('DRILL_VIEW', item.id, origin, { name: item.name }, null, { id: item.parentId }).url;
  } catch {
    return null;
  }
}

// Best-effort Domo object URL for a usage item. Returns null when the
// type/origin is unknown or the URL can't be built.
function buildObjectUrl(typeKey, item, origin) {
  const domoTypeId = TYPE_KEY_TO_DOMO_TYPE[typeKey];
  if (!domoTypeId || !origin) return null;
  try {
    const metadata = typeKey === 'alerts' ? alertObjectMetadata(item) : { name: item.name };
    return new DomoObject(domoTypeId, item.id, origin, metadata).url;
  } catch {
    return null;
  }
}

// Every selectable leaf under a group: each usage row, plus the drills nested
// under a card. A card shown only for its drills is skipped itself.
function collectLeaves(children, indirectIds) {
  const leaves = [];
  for (const child of children || []) {
    if (!indirectIds.has(child.id)) leaves.push(child);
    if (child.children) leaves.push(...collectLeaves(child.children, indirectIds));
  }
  return leaves;
}

// Plural group label for a usage type, taken from the object type model so the
// casing matches everywhere it's shown. None of these types pluralize
// irregularly, so a trailing "s" is enough.
function typeGroupLabel(typeKey) {
  const name = getObjectType(TYPE_KEY_TO_DOMO_TYPE[typeKey])?.name || typeKey;
  return `${name}s`;
}
