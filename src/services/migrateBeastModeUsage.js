import { batchWithFallback } from '@/utils/batchWithFallback';
import { parseBeastModeLinks } from '@/utils/beastModeLinks';
import { BEAST_MODE_UPDATE_CHUNK_SIZE, MIGRATION_WRITE_CONCURRENCY } from '@/utils/constants';
import { promisePool } from '@/utils/promisePool';
import { RETRY_SAFE } from '@/utils/retry';

import { repointNestedBeastModeToColumn } from './columnRewriter';
import { deleteFunction, getFunctionTemplate, updateDatasetFunctions } from './functions';
import { describeSwapFailure, swapCardInput } from './migrateDownstreamContent';

/** Content types repointed by this view, in the order their progress fills. */
export const MIGRATE_BEAST_MODE_TYPES = [{ key: 'beastModes' }, { key: 'cards' }];

/**
 * Repoint everything that uses one Beast Mode onto a replacement on the same
 * dataset — either another Beast Mode or one of the dataset's own columns —
 * then optionally delete the original.
 *
 * This is the single-Beast-Mode counterpart to `remapDatasetColumns`: it drives
 * the shared card executor with `targetId === originId === datasetId`, so that
 * executor's dataset-id sweep is a no-op and only the Beast Mode remaps take
 * effect. Nothing is created and no id changes, so the two phases are
 * independent; Beast Modes run first only so progress fills top-to-bottom like
 * the migrate and remap flows.
 *
 * Cards reference a dataset Beast Mode by `legacyId`, so a card-saved origin
 * cannot be repointed that way: its definition lives inside its own card, and
 * `swapCardInput`'s `cardBeastModeResolutions` is the path that drops the
 * card-level copy and repoints its references onto a dataset Beast Mode.
 *
 * A column target takes a different path in both phases, because a card names a
 * column at a different key than a Beast Mode and a formula names one with a
 * backticked ref rather than a `DOMO_BEAST_MODE` call. Either origin works:
 * dropping a card-saved one is the same `dropCardFormula` edit.
 *
 * @param {Object} params
 * @param {string} params.datasetId - The dataset both Beast Modes read; passed as both origin and target.
 * @param {boolean} [params.deleteOrigin] - Delete the origin once nothing references it. Only honored when every discovered usage was selected, every write succeeded, and no unmappable usage remains.
 * @param {boolean} [params.hasUnmappableUsage] - The origin has active links this tool can't repoint, so it can never become unused.
 * @param {(update: {completed: number, total: number}) => void} [params.onItemProgress] - Fired as individual items land, for a "12/29 items" style readout. Cards report one at a time because each is its own PUT; the nesting Beast Modes report as one batch, since Domo takes them in a single bulk write.
 * @param {(update: {count: number, result?: Object, status: string, typeKey: string}) => void} [params.onProgress] - Per-type, for the list's group rows.
 * @param {{id: any, legacyId: string|null, name: string, savedOn: Object|null}} params.origin
 * @param {Array<{id: any, isDrill?: boolean, name: string, urn?: string|null}>} params.selectedCards - Cards and drills to rewrite, including the owner card of any card-saved Beast Mode that nests the origin.
 * @param {Array<{id: any, name: string, template: Object|null}>} params.selectedNestingBeastModes - DATASET-saved nesting parents only; card-saved ones ride along in `selectedCards`.
 * @param {boolean} [params.selectionIsComplete] - Every discovered usage is in the selection.
 * @param {number|null} [params.tabId]
 * @param {{aggregation?: string|null, id: any, kind?: 'beastMode'|'column', legacyId?: string|null, name: string}} params.target - A column target carries its name in `name` and no ids; `aggregation` fills the value slots the origin used to aggregate itself.
 * @returns {Promise<{
 *   originDelete: {attempted: boolean, error: string|null, skipReason: string|null, succeeded: boolean},
 *   results: Map<string, {attempted: Array, count: number, errors: Array, failed: number, succeeded: number}>
 * }>}
 */
export async function migrateBeastModeUsage({
  datasetId,
  deleteOrigin = false,
  hasUnmappableUsage = false,
  onItemProgress,
  onProgress,
  origin,
  selectedCards = [],
  selectedNestingBeastModes = [],
  selectionIsComplete = false,
  tabId = null,
  target
}) {
  const results = new Map();
  const toColumn = target.kind === 'column';
  const numericRemap = toColumn ? null : { [String(origin.id)]: String(target.id) };

  // One shared counter across both phases, so the readout is a single
  // "N of M items" rather than a per-phase reset. A failed item still counts as
  // handled: the tally tracks work done, and the failures surface separately.
  const total = selectedCards.length + selectedNestingBeastModes.length;
  let completed = 0;
  const reportItems = (n) => {
    completed += n;
    onItemProgress?.({ completed, total });
  };

  onItemProgress?.({ completed: 0, total });

  await repointNestingBeastModes({
    numericRemap,
    onProgress,
    origin,
    reportItems,
    results,
    selectedBeastModes: selectedNestingBeastModes,
    tabId,
    target
  });

  await repointCards({
    datasetId,
    numericRemap,
    onProgress,
    origin,
    reportItems,
    results,
    selectedCards,
    tabId,
    target
  });

  return {
    originDelete: await deleteOriginIfUnused({
      deleteOrigin,
      hasUnmappableUsage,
      origin,
      results,
      selectionIsComplete,
      tabId
    }),
    results
  };
}

/**
 * Reduce a nesting Beast Mode's template to an update entry whose only change is
 * the `DOMO_BEAST_MODE(<id>)` reference it nests.
 *
 * Identity fields (`id`, `legacyId`, `links`, `owner`, `persistedOnDataSource`)
 * are PRESERVED so this updates the existing Beast Mode rather than creating
 * one, keeping every card that references IT resolving. `links` go back as Domo
 * stored them: Domo rejects an update that changes them ("Function links cannot
 * be updated using the update template endpoint"), and a parent's links name its
 * own parents rather than the child being swapped, so they are genuinely
 * unchanged. `functionTemplateDependencies` is dropped rather than remapped
 * because Domo derives nesting server-side from the expression and sending the
 * list makes the bulk write reject a nested Beast Mode.
 *
 * Deliberately not `remapNestedBeastModeIds`, which also rewrites the dependency
 * list and the `FUNCTION_TEMPLATE` links: the two fields this endpoint won't
 * take.
 *
 * A column target swaps the call for a backticked ref instead, which also moves
 * the reference into `columnPositions`.
 */
function buildNestingUpdateEntry(template, { columnName, numericRemap, originId }) {
  const entry = JSON.parse(JSON.stringify(template));
  delete entry.checkSum;
  delete entry.created;
  delete entry.functionTemplateDependencies;
  delete entry.lastModified;
  if (columnName) {
    repointNestedBeastModeToColumn(entry, { columnName, expressionField: 'expression', originNumericId: originId });
  } else if (typeof entry.expression === 'string') {
    entry.expression = entry.expression.replace(/DOMO_BEAST_MODE\(\s*(\d+)\s*\)/g, (match, id) =>
      numericRemap[id] ? `DOMO_BEAST_MODE(${numericRemap[id]})` : match
    );
  }
  return entry;
}

/**
 * Delete the origin once the repoint has left nothing referencing it. Refuses on
 * anything short of a clean sweep: a partial failure or a partial selection
 * means something still points at it, and Domo deletes a referenced Beast Mode
 * without complaint, breaking those cards silently. The links are re-read just
 * before deleting, since the usage the view listed was read when it opened.
 */
async function deleteOriginIfUnused({ deleteOrigin, hasUnmappableUsage, origin, results, selectionIsComplete, tabId }) {
  const idle = { attempted: false, error: null, skipReason: null, succeeded: false };
  if (!deleteOrigin) return idle;

  const failed = [...results.values()].reduce((sum, r) => sum + r.failed, 0);
  if (failed > 0) {
    return { ...idle, skipReason: 'something still uses it because part of the repoint failed' };
  }
  if (!selectionIsComplete) {
    return { ...idle, skipReason: 'some of what uses it was left out of the selection' };
  }
  if (hasUnmappableUsage) {
    return { ...idle, skipReason: "usage this tool can't repoint still references it" };
  }

  let remaining;
  try {
    const { cardIds, drillRefs, nestedByIds, otherLinks } = parseBeastModeLinks(
      (await getFunctionTemplate(origin.id, tabId)).links
    );
    remaining = cardIds.length + drillRefs.length + nestedByIds.length + otherLinks.reduce((sum, l) => sum + l.count, 0);
  } catch (err) {
    return { ...idle, skipReason: `its current usage couldn't be checked (${err?.message || String(err)})` };
  }
  if (remaining > 0) {
    return { ...idle, skipReason: `Domo still lists ${remaining} use${remaining === 1 ? '' : 's'} of it` };
  }

  try {
    await deleteFunction({ functionId: origin.id, tabId });
    return { attempted: true, error: null, skipReason: null, succeeded: true };
  } catch (err) {
    return { attempted: true, error: err?.message || String(err), skipReason: null, succeeded: false };
  }
}

/**
 * Translate a Beast Mode bulk-update rejection into something actionable, or
 * pass it through unchanged.
 *
 * Two translated cases. `ILLEGAL_DEPTH`: Domo allows a Beast Mode to nest
 * another but not one that itself nests a third, so repointing a nesting Beast
 * Mode onto a target that already nests something makes it two levels deep. The
 * links rejection: Domo won't let this endpoint change a template's nesting at
 * all, which no payload of ours can work around.
 */
function describeBeastModeUpdateError(err) {
  const message = err?.message || String(err);
  if (message.includes('ILLEGAL_DEPTH')) {
    return (
      'Domo allows only one level of Beast Mode nesting, and the Beast Mode being pointed to already nests ' +
      'another. Pick a target that does not nest another Beast Mode.'
    );
  }
  if (message.includes('Function links cannot be updated')) {
    return "Domo would not change this Beast Mode's nesting. Edit its formula in Domo to reference the new Beast Mode.";
  }
  return message;
}

/**
 * Rewrite each selected card's references from the origin Beast Mode onto the
 * target, one PUT per card so a card that both uses the origin directly and
 * hosts a Beast Mode nesting it is fixed in a single write.
 *
 * A dataset-saved origin is repointed by `legacyId` (a `calculation_<uuid>`, so
 * the executor's whole-JSON sweep is collision-safe). A card-saved origin is
 * repointed by a `useTarget` resolution instead, which also drops its card-level
 * copy. `numericRemap` rides along either way for card-level formulas that nest
 * the origin.
 *
 * A column target replaces all three with one `beastModeToColumn` edit, which
 * reshapes the references, rewrites the formulas that nest the origin, and drops
 * a card-saved origin's own definition.
 *
 * Writes the `results`/`onProgress` entry for the `cards` type in place.
 */
async function repointCards({
  datasetId,
  numericRemap,
  onProgress,
  origin,
  reportItems,
  results,
  selectedCards,
  tabId,
  target
}) {
  if (selectedCards.length === 0) return;

  const attempted = selectedCards.map((c) => ({ id: c.id, name: c.name || String(c.id) }));
  onProgress?.({ count: selectedCards.length, status: 'transferring', typeKey: 'cards' });

  const isCardSavedOrigin = Boolean(origin.savedOn);
  const toColumn = target.kind === 'column';
  const beastModeToColumn = toColumn
    ? {
        aggregation: target.aggregation || null,
        columnName: target.name,
        dropCardFormula: isCardSavedOrigin,
        originLegacyId: origin.legacyId,
        originNumericId: origin.id
      }
    : undefined;
  const beastModeIdRemap =
    !toColumn && !isCardSavedOrigin && origin.legacyId && target.legacyId
      ? { [origin.legacyId]: target.legacyId }
      : undefined;
  const cardBeastModeResolutions =
    !toColumn && isCardSavedOrigin && origin.legacyId && target.legacyId
      ? [
          {
            disposition: 'useTarget',
            originLegacyId: origin.legacyId,
            originTemplateId: origin.id,
            targetLegacyId: target.legacyId,
            targetTemplateId: target.id
          }
        ]
      : undefined;

  const responses = await promisePool(
    selectedCards.map((card) => async () => {
      const resp = await swapCardInput({
        beastModeIdRemap,
        beastModeNumericRemap: numericRemap || undefined,
        beastModeToColumn,
        cardBeastModeResolutions,
        cardId: card.id,
        originId: datasetId,
        tabId,
        targetId: datasetId,
        urn: card.urn
      });
      reportItems?.(1);
      return resp;
    }),
    { concurrency: MIGRATION_WRITE_CONCURRENCY }
  );
  const errors = [];
  let succeeded = 0;
  responses.forEach((settled, index) => {
    const resp = settled.status === 'fulfilled' ? settled.value : { error: settled.reason?.message, success: false };
    if (resp?.success) succeeded++;
    else errors.push({ error: describeSwapFailure(resp), id: selectedCards[index].id });
  });

  const result = { attempted, count: selectedCards.length, errors, failed: errors.length, succeeded };
  results.set('cards', result);
  onProgress?.({ count: selectedCards.length, result, status: 'done', typeKey: 'cards' });
}

/**
 * Repoint each selected dataset-saved Beast Mode that nests the origin so it
 * nests the target Beast Mode, or reads the target column, instead. Saved with
 * one bulk update.
 *
 * Writes the `results`/`onProgress` entry for the `beastModes` type in place.
 */
async function repointNestingBeastModes({
  numericRemap,
  onProgress,
  origin,
  reportItems,
  results,
  selectedBeastModes,
  tabId,
  target
}) {
  if (selectedBeastModes.length === 0) return;

  const attempted = selectedBeastModes.map((bm) => ({ id: bm.id, name: bm.name || String(bm.id) }));
  onProgress?.({ count: selectedBeastModes.length, status: 'transferring', typeKey: 'beastModes' });

  const errors = [];
  const entries = [];
  for (const bm of selectedBeastModes) {
    try {
      // A definition that didn't come back is this Beast Mode's failure alone,
      // reported and skipped rather than failing the others with it.
      const template = bm.template || (await getFunctionTemplate(bm.id, tabId));
      if (!template) {
        errors.push({ error: `Could not read the formula of "${bm.name || bm.id}"`, id: bm.id });
        continue;
      }
      entries.push({
        entry: buildNestingUpdateEntry(template, {
          columnName: target.kind === 'column' ? target.name : null,
          numericRemap,
          originId: origin.id
        }),
        id: bm.id
      });
    } catch (err) {
      errors.push({ error: err?.message || String(err), id: bm.id });
    }
  }

  let succeeded = 0;
  if (entries.length > 0) {
    const write = (chunk) => updateDatasetFunctions({ functions: chunk.map((c) => c.entry), tabId });
    const outcomes = await batchWithFallback(entries, {
      chunkSize: BEAST_MODE_UPDATE_CHUNK_SIZE,
      profile: RETRY_SAFE,
      sendBatch: write,
      sendOne: (entry) => write([entry])
    });
    for (const outcome of outcomes) {
      if (outcome.ok) succeeded++;
      else errors.push({ error: describeBeastModeUpdateError(outcome.error), id: outcome.item.id });
    }
  }

  // Reported as one batch: Domo takes the set in bulk writes, so there is no
  // per-Beast-Mode moment to report.
  reportItems?.(selectedBeastModes.length);

  const result = { attempted, count: selectedBeastModes.length, errors, failed: errors.length, succeeded };
  results.set('beastModes', result);
  onProgress?.({ count: selectedBeastModes.length, result, status: 'done', typeKey: 'beastModes' });
}
