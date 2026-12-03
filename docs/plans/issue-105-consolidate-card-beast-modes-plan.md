---
published: false
---

# #105: Consolidate Card Beast Modes with the Same Name and Formula

Status: **draft, not yet decided**. This is the plan for [#105](https://github.com/brycewc/domo-toolkit/issues/105), written 2026-12-03 against branch `2.0.0`. Unlike the six issues in [open-issues-plan.md](open-issues-plan.md), #105 was filed on 2026-11-27, after that planning cycle closed, so it has **not** been through the investigator/critic/reviser passes, its product decisions are **not** settled, and its new API mechanics are **not** yet verified live. The issue body is empty, so this plan works from the title alone and records, rather than resolves, the open questions. Cross-issue infrastructure, the landing order, and the shared Beast Mode plumbing it builds on live in [open-issues-plan.md](open-issues-plan.md); #105 sits downstream of [#6](issue-6-replace-beast-mode-columns-plan.md).

API claims carry one of these tags: **VERIFIED-LIVE** (called on domo.domo.com and the response inspected, by the #6 plan), **VERIFIED-CODE** (already used the same way in `src/`), **SPEC-ONLY** (from the OpenAPI spec, not exercised), or **INFERRED**. Claims specific to #105's consolidation mechanics are mostly **INFERRED** and carry an explicit **NEEDS-LIVE-CHECK** where a scratch probe has to settle them before build. No live calls were made for this plan.

## What must happen before this is a buildable plan

Two gates, in order:

1. **The maintainer settles the open decisions** in [Decisions](#decisions) (D105.1 to D105.6). The biggest is D105.2: what a consolidated survivor becomes (a shared card-level Beast Mode, or a promoted dataset-level one). The rest of the design branches on it.
2. **The live checks in [Live verification required](#live-verification-required-before-build) pass.** The consolidation mechanic rests on three behaviors no code in this repo exercises: whether one card-level template can be referenced by several cards, how a consuming card is repointed to a different template, and the name-collision rule when a survivor and its duplicates briefly coexist. If any of these does not hold, the primary interpretation changes.

Until both are done, treat this as a scoping document, not an implementation plan.

## Summary

**Problem.** A card-level Beast Mode is a formula saved on one card rather than on the dataset (VERIFIED-CODE: a `DATA_SOURCE` link with `visible: false`, the owning card the single `visible` `CARD` link; `src/utils/beastModeLinks.js`, `getCardBeastModes` in `src/services/functions.js`). When several analysts each build a card off the same dataset and each writes the same inline Beast Mode ("Net Revenue", "Days to Close", the same `CASE` expression), the dataset accumulates many card-level Beast Modes that are byte-for-byte the same formula under the same name, one per card. They clutter the Beast Mode Manager, make a column rename (see #6) N times the work, and hide that the cards are really all computing one thing. Nothing in Domo collapses them.

**Who benefits.** Dataset owners and content admins cleaning up a heavily-used dataset, anyone auditing or governing Beast Modes, and anyone about to run #6's column replace who would rather fix one Beast Mode than forty copies.

**Interpretations considered.**

1. **Collapse each group of identical card-level Beast Modes to a single surviving Beast Mode, repoint every consuming card to the survivor, and remove the redundant templates (primary, pending D105.2).** "Identical" is same dataset, same name, same expression. Whether the survivor stays card-level (shared across the cards) or is promoted to a dataset-level Beast Mode is D105.2.
2. **Within a single card only:** collapse duplicate card-level Beast Modes that coexist on one card (same name and formula appearing more than once in that card's definition). A narrower, lower-risk slice of interpretation 1, and a plausible reading of "saved on a card." Covered as the card-scope entry point (D105.3), not a separate tool.
3. **Promote-to-dataset without deduping:** for each card-level Beast Mode, offer "save to the dataset," matching Domo's own "duplicate to dataset" bulk action. Rejected as the whole tool: Domo already has that action, and done naively across duplicates it creates dataset-level duplicates rather than removing them. Promotion is in scope only as the survivor mechanism under D105.2, applied once per group.
4. **Instance-wide name-and-formula dedup across all Beast Modes, dataset-level included.** Rejected for v1 (D105.4). The issue says "saved on a card," a formula only means the same thing against one dataset's schema, and merging dataset-level Beast Modes has a far larger blast radius (every consumer across the instance).

**Primary interpretation:** 1, scoped per dataset, with the within-card case (2) as the card-scope entry point. The survivor question (D105.2) is the one decision the build cannot start without.

**Prerequisites.** #105 builds on #6's Beast Mode infrastructure and the beta phases #6 waits for, so it lands after #6 (see [Dependencies and landing order](#dependencies-and-landing-order)). It introduces no new batch, retry, journal, or run-lock machinery.

## Scope check

**Can a user already do this easily in Domo's UI? No.** From the #6 investigation of Domo's Data Center Beast Mode Manager bundle (VERIFIED-LIVE in #6):

- The Beast Mode Manager can filter by name, dataset, card, owner, type, and more, but has **no "duplicates" view** and no name-plus-formula grouping. It never surfaces that two Beast Modes are identical.
- Its bulk actions (`dcBeastModeBulkService`, Content Admin, capped at 100) are lock, unlock, change owner, duplicate to dataset, archive, unarchive, delete. **None consolidates or deduplicates.** "Duplicate to dataset" copies a card Beast Mode onto the dataset; run across a set of duplicates it multiplies them rather than merging them.
- Repointing a card from one Beast Mode to another is not an action Domo exposes at all; a user would rebuild each card's formula by hand.

So both halves are new: finding the identical-card-Beast-Mode groups, and collapsing each to one with the consumers repointed. This fits the project's scope rule (batches an operation Domo offers either not at all or one-at-a-time, and exposes hidden structure).

**What already exists in this codebase to reuse** (re-checked for this plan):

| File                                                                                                                        | What it does                                                                                                                                                                | Reuse for #105                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/services/functions.js` `getCardBeastModes(datasetId)`                                                                  | Returns the card-level Beast Modes on a dataset's cards, each with `activeCardIds`, `legacyId`, `name` (VERIFIED-CODE).                                                     | The scan's source in dataset scope. Already excludes variables and dataset-saved Beast Modes.                                                             |
| `src/services/functions.js` `getBeastModesSavedOnCard({ cardId, datasetIds, drillIds })`                                    | Returns the card-level Beast Modes saved on one card or its drills (VERIFIED-CODE).                                                                                         | The scan's source in card scope (D105.3).                                                                                                                 |
| `src/services/functions.js` `getFunctionTemplate(id)`, `hydrateFunctionTemplates(bms)`                                      | Full template incl. `expression`, `name`, `links`, `legacyId` (VERIFIED-CODE). `hydrateFunctionTemplates` now returns `{ failures, templates }` (pre-existing bug 5, done). | Reads expressions to group by formula, and the fresh read before writing. Grouping needs the expression, which the search response omits (VERIFIED-LIVE). |
| #6's `searchFunctionsPage` + `POST /functions/template/expressions`                                                         | Paged search plus the bulk-expression read #6 adds to `functions.js` (VERIFIED-LIVE in #6, not yet in `src`).                                                               | Instance-wide scan if D105.4 ever opens it; the bulk-expression read makes grouping cheap. #105 adds no fifth search copy.                                |
| `src/utils/beastModeLinks.js` `beastModeSaveTarget`, `datasetIdFromBeastModeLinks`, `parseBeastModeLinks`, `rootCardIdsFor` | Pure link readers: save target card/drill, owning dataset, active consumers (VERIFIED-CODE).                                                                                | Grouping key (dataset), the consumer set per Beast Mode, and the survivor's home card.                                                                    |
| `src/services/cards.js` `getCardDefinition({ cardId })`, `getCardsByIds`                                                    | `PUT /api/content/v3/cards/kpi/definition` returns `formulas[]` with `templateId` and `formula` (VERIFIED-CODE; #6 finding 10 VERIFIED-LIVE). `getCardsByIds` for titles.   | Reading each consuming card's formula slots, and card titles for the review. The repoint write path is the open mechanic (NEEDS-LIVE-CHECK).              |
| `src/services/functions.js` `updateDatasetFunctions`, `bulkDeleteFunctions`, `deleteFunction`                               | Bulk template save (`POST /functions/bulk/template`), bulk delete, single delete (VERIFIED-CODE; #6 VERIFIED-LIVE).                                                         | Promotion (create the dataset survivor) and removing redundant templates.                                                                                 |
| `src/components/views/DeleteUnusedBeastModesView.jsx`, `GetBeastModesView.jsx`                                              | Beast Mode list/selection views; `DeleteUnused` batches of 50 with per-id fallback, locked rows unselected.                                                                 | List, selection, and confirm patterns; grouped review shape.                                                                                              |
| `src/components/SqlBlock.jsx` (+ #6's `identifiers` prop)                                                                   | Prism-highlighted SQL.                                                                                                                                                      | Show each group's shared formula once.                                                                                                                    |
| #6's `batchWithFallback`, `withRetry` (1.2); `createRunJournal` (1.3); `useRunLock` (1.6); hold constants                   | The shared batch/retry/journal/lock built or adopted by #6 and the beta phases.                                                                                             | The write phase. #105 builds none of it (see [Dependencies and landing order](#dependencies-and-landing-order)).                                          |

## API and platform findings

What is already established (from code and from #6's live work), then what #105 still has to prove.

**Established (VERIFIED-CODE or VERIFIED-LIVE in #6):**

1. A card-level Beast Mode is a function template whose `DATA_SOURCE` link is `visible: false`, with the owning card/drill the single `visible` `CARD` link. `beastModeSaveTarget` and `getCardBeastModes` rely on this (VERIFIED-CODE).
2. The search response (`POST /functions/search`) carries no `expression`; it has to be read per template (`getFunctionTemplate`) or in bulk (`POST /functions/template/expressions`, VERIFIED-LIVE in #6, ~1,000 ids in ~220 ms). So grouping by formula costs one expression read per candidate, batchable.
3. A card's definition (`PUT /api/content/v3/cards/kpi/definition`) lists `formulas[]` with `templateId` and a `formula` equal to the template `expression`, plus `referenceCount` and `usedByOtherCards` (VERIFIED-LIVE in #6, finding 10). `usedByOtherCards` existing at all is the signal that a template **can** be referenced by more than one card, which is what interpretation 1's repoint depends on.
4. The bulk template save (`POST /functions/bulk/template`) is atomic per call, recomputes derived fields from the expression, and sets `certificationStatus: EXPIRED` on any edit (VERIFIED-LIVE in #6). Relevant if the survivor is edited rather than reused as-is.
5. A dataset rejects saving a card whose card-level Beast Mode shares a name with a **dataset-saved** Beast Mode on that dataset (VERIFIED-CODE, documented on `getCardBeastModes`). This is the constraint the promotion path (D105.2) has to sequence around.

**NEEDS-LIVE-CHECK (new to #105, INFERRED until a scratch probe settles each):**

6. **Can one card-level template be referenced by several cards, and does a card persist a reference to a template saved on a different card?** `usedByOtherCards` implies yes, but no code here creates that state. This is the hinge of interpretation 1's "keep one card-level survivor, repoint the rest." If a card can only reference a template on itself, the survivor must be promoted to the dataset (D105.2 collapses to the promote option).
7. **How is a consuming card repointed?** The likely path is: read the card's `kpi/definition`, change the duplicate's `templateId` (and matching `formula`) in `formulas[]` to the survivor, and write the card back through the card save (`PUT /api/content/v3/cards/kpi`, SPEC-ONLY `createCard`/update). Whether a lighter reassign exists, and the exact save body, are unknown. Repointing by rewriting a whole card definition is materially riskier than #6's template-only edits, so this needs a clean scratch probe.
8. **The name-collision sequencing.** If the survivor is promoted to the dataset while a duplicate card-level Beast Mode of the same name still exists, finding 5 says the consuming card will not save. So the order is almost certainly: repoint every consumer first, then remove the redundant card-level templates, then (if promoting) the survivor is the dataset one. Confirm the failure mode and that the ordering avoids it.
9. **What "delete" should be, delete vs archive.** #6 finding 14 (VERIFIED-LIVE) showed archived card Beast Modes with no active links and no card referencing them: archiving is what Domo does to an unused one. A redundant template with zero remaining consumers after repoint is exactly that state, so archive may be the safer terminal action than hard delete. D105.5.

**Permissions.** The #6 rights analysis applies: `content.card.edit` ("Create, edit and delete Cards, Drill views, and Beast Modes to which you have access", authority dataset `073c76f1-c846-48fd-876c-34d98d89a07b`, VERIFIED-LIVE in #6) is the authority for both editing Beast Modes and editing cards, which is exactly the pair this tool touches. `content.admin` also qualifies. This matches the DX.3 / D6.4 gate the other card and Beast Mode write tools use.

## Design (primary interpretation, pending decisions)

Everything below assumes interpretation 1 and will be revised once D105.2 is settled; where the survivor choice changes a step it is called out.

**Where it lives.** A new side panel view, `consolidateCardBeastModes`, launched by a new action button in the expandable action bar, rendering in both popup and side panel and opening into the side panel (the same pattern as #6's `ReplaceBeastModeColumns`).

**Enabled contexts** (`src/utils/availableActions.js`), pending D105.3:

- Datasets (every type; data models excluded for the same reason as #6, their formulas are table-qualified and their `schemas/latest` is empty). Scope is that dataset's card-level Beast Modes.
- `CARD` (and worksheet/app card contexts that resolve to a card). Scope is that one card's card-level Beast Modes (interpretation 2).
- Rights gate: `content.card.edit` or `content.admin` (D105.6, matching DX.3 / D6.4).
- Instance-wide scope is out for v1 (D105.4).

**Data flow.** All reads and writes run in the side panel and reach the page through `executeInPage`, authenticated by the page session, exactly as every Beast Mode service does today.

```
Side panel view
  1. scan:    getCardBeastModes(datasetId)  (or getBeastModesSavedOnCard in card scope)
              -> candidate card-level Beast Modes
  2. enrich:  read each candidate's expression (hydrateFunctionTemplates / bulk expressions),
              read each consuming card's kpi/definition formula slots, read card titles
  3. group:   bucket by (datasetId, name, normalized expression); keep only buckets of size > 1
  4. plan:    per group pick a survivor, list the consumers to repoint and the templates to remove,
              compute flags (locked, certified, drill-only, cross-dataset) and default selection
  5. apply:   for each selected group: repoint every consumer to the survivor, then remove the
              redundant templates; (if promoting) create the dataset survivor first
  6. result:  per-group outcome, Retry Failed, Rescan, a link to the run in Recent Runs
```

**Grouping key.** `(datasetId, name, expression)`. Rationale:

- **Dataset in the key:** a formula only computes the same thing against one schema, so identical text on two datasets is not "the same Beast Mode." `getCardBeastModes` is already per dataset.
- **Name in the key:** the issue says "same name and formula," and a shared survivor has to carry one name.
- **Expression match:** start **exact** (conservative, true duplicates only). Whitespace- or case-insensitive matching is a later refinement (D105.1); loosening it risks merging Beast Modes a user considers distinct. Comment- and string-aware normalization is available (`eachExpressionRef`) if D105.1 wants it, but exact text is the safe default.
- Only buckets of size greater than 1 are shown. A singleton is not a duplicate.

**Survivor and repoint (the mechanic D105.2 and the live checks gate).** For each group:

- **Survivor = one card-level template (option A):** pick a stable survivor (e.g. oldest `created`, or the one on the most-referenced card), repoint every other consumer's `formulas[]` slot to the survivor's `templateId`, then archive/delete the now-unreferenced templates. Depends on finding 6 holding.
- **Survivor = a promoted dataset-level Beast Mode (option B):** create one dataset-saved Beast Mode with the shared name and expression, repoint every consumer to it, then remove all the card-level copies. Sequenced after repoint to dodge the name collision (finding 8). Makes the formula visible to everyone on the dataset, which is a visibility change the confirm must state.

Either way the repoint itself is the card-definition write in finding 7, which is the riskiest step and the reason this plan is gated on a live probe.

**New service: `src/services/consolidateCardBeastModes.js`** (shape, pending decisions):

```js
export async function scanDuplicateCardBeastModes({ datasetIds, isCancelled, onProgress, scope, tabId })
// -> { groups: Group[], scanned, total }
// Group = { datasetId, expression, members: Member[], name, survivorId }
// Member = { cardIds: string[], certificationStatus, id, legacyId, locked, saveTarget }

export function planConsolidation({ currentUser, groups, mode, userRights })
// mode: 'shareCardLevel' | 'promoteToDataset'  (D105.2)
// -> PlanGroup[] = Group & { canEdit, consumersToRepoint, defaultSelected, flags, templatesToRemove }

export async function applyConsolidation({ groups, mode, onProgress, run, tabId })
// -> { failed: [{ error, groupKey }], skipped: [...], succeeded: [...] }
```

Reuses `getCardBeastModes` / `getBeastModesSavedOnCard`, `hydrateFunctionTemplates`, `getCardDefinition`, `getCardsByIds`, `beastModeSaveTarget` / `parseBeastModeLinks` / `rootCardIdsFor`, `updateDatasetFunctions` / `bulkDeleteFunctions`, #6's `batchWithFallback` / `withRetry`, the 1.3 journal, and 1.6's `useRunLock`. It adds no batch or retry machinery of its own.

**Run record.** Per DX.4, no new tool journals until 1.3 ships for Transfer Ownership and Duplicate User and each is revisited. #105 follows that: either it lands after #6 and reuses the journal from the start (preferred, since it is a destructive repoint-and-delete with a strong case for a durable before/after record), or it keeps an in-memory result and revisits journaling later. This is folded into D105.6 / the DX.4 revisit.

## UX (sketch, pending decisions)

**Entry point.** Button **Consolidate Duplicate Beast Modes** (Title Case per `code-style.md`), a distinct unused icon (candidate: a "merge" glyph; confirm none clashes with Remap Columns' `column-edit.svg`, Migrate Content's `swap-horizontal.svg`, or #6's `column-arrows-in.svg`). Tooltip, no trailing period to match the siblings: "Find card Beast Modes on this dataset that share a name and formula, and merge each set into one".

**Flow.**

1. **Scan.** Progress and Cancel while reading candidates and expressions.
2. **Review.** One row per duplicate group: the shared name, a count ("4 copies on 4 cards"), the shared formula once in `SqlBlock`, the chosen survivor, and the cards to repoint nested beneath. Chips: `Locked`, `Certified` / `Certification requested` (if any member is, since the survivor write may expire it), `Drill Beast Mode`, `On other datasets too` (a name+formula that also appears elsewhere, informational). Select groups, then **Consolidate N sets**.
3. **Confirm.** AlertDialog, a hold (`HOLD_DURATION_BULK`, or `FULL` when certification is at stake) because it deletes templates and rewrites card definitions. Body states exactly what happens: "Each set becomes one Beast Mode. The cards using the copies will point at it, and the extra copies are removed." For the promote option it adds the visibility line: "The surviving Beast Mode is saved to the dataset, so everyone building on it will see it."
4. **Applying.** Progress, no cancel.
5. **Results.** Per-group outcome, Retry Failed, Rescan, View in Recent Runs (if journaling).

**Default selection.** A group starts selected when every member is editable (`canEdit`) and carries no warning flag; a group with a locked-and-not-editable member, or a certified/requested member, starts unselected and opt-in, matching #6's one-rule default.

**Empty state.** Toast **No Duplicates Found**, "No card Beast Modes on **<dataset>** share a name and formula." The view stays on the scan screen.

## Decisions

Open and **UNDECIDED**. IDs are `D105.<n>`. Each gives options and a planning recommendation; none is settled. These are not in [open-issues-plan.md](open-issues-plan.md)'s `Decisions` section, which is the settled cross-issue set for the original six.

### D105.1. How exact must "same formula" be?

1. **Exact expression text** (recommended for v1). Only true byte-for-byte duplicates merge. Safest; may miss copies that differ only in whitespace.
2. Whitespace- and case-insensitive (trim, collapse runs of whitespace, lowercase refs via `eachExpressionRef`). Catches more, risks merging Beast Modes a user sees as distinct.
3. Semantic (parse-tree) equality. Out of scope; no parser here.

Recommendation: 1 for v1, with 2 as a later opt-in toggle. "Same formula" in the title reads as exact.

### D105.2. What does a consolidated survivor become? (the hinge)

1. **A single card-level Beast Mode shared by the group's cards** (repoint, keep card-level). Smallest visibility change; **depends on finding 6** (a card can reference a template on another card).
2. **A promoted dataset-level Beast Mode** (one dataset-saved survivor, all card copies removed). Cleaner end state and the natural "consolidate," but changes visibility and must sequence around the name collision (finding 8).
3. Offer both as a mode the user picks per run.

Recommendation: decide after the live checks. If finding 6 holds, 1 is the least invasive default with 2 offered; if it does not, 2 is the only option and the tool is a promote-and-dedup.

### D105.3. Which scopes: dataset, single card, both?

1. Dataset scope only (simplest; `getCardBeastModes` fits).
2. Dataset and single-card scope (recommended). Card scope is interpretation 2, a safe narrow slice, and `getBeastModesSavedOnCard` already exists.
3. Add instance-wide (see D105.4).

Recommendation: 2.

### D105.4. Instance-wide?

1. No for v1 (recommended). Grouping is per dataset anyway, and an instance scan is #6-sized work for a cleanup tool.
2. Yes, reusing #6's `searchFunctionsPage` and bulk-expression read, grouped per dataset.

Recommendation: 1; revisit once the dataset-scope tool is proven.

### D105.5. Remove redundant templates by delete or archive?

1. **Archive** (recommended). #6 finding 14 showed archiving is Domo's own terminal state for an unused Beast Mode, and it is reversible.
2. Hard delete (`bulkDeleteFunctions`). Matches "consolidate" literally but is irreversible.
3. User picks.

Recommendation: 1, stated plainly in the confirm, with the run record capturing each removed template's id and formula.

### D105.6. Rights gate and journaling.

1. Gate on `content.card.edit` or `content.admin` (recommended, matches DX.3 / D6.4), and journal the run through 1.3 from the start since it is a destructive repoint-and-delete (the strongest DX.4-revisit candidate).
2. Same gate, no journal until the DX.4 revisit; keep an in-memory result.

Recommendation: 1.

## Live verification required before build

Each on a scratch dataset and scratch cards named `domo-toolkit-probe-105-*`, created and deleted for the probe, following the same discipline as the #6 appendix (writes only to scratch objects, each confirmed gone afterward):

1. **Multi-card reference (finding 6).** Create two scratch cards on one scratch dataset, each with an identical card-level Beast Mode (same name, same expression). Read both `kpi/definition`s and confirm `usedByOtherCards` / the two distinct `templateId`s. Then attempt to repoint card B's slot to card A's `templateId` via the card save and confirm it persists on re-read. Pass/fail decides D105.2 option 1.
2. **Repoint write path (finding 7).** Nail down the exact card save request that changes a `formulas[]` slot's `templateId` (and whether `formula` must match), and that it leaves the rest of the card untouched.
3. **Name-collision order (finding 8).** With a promoted dataset-level survivor of the same name, confirm a consuming card that still carries the card-level duplicate fails to save, and that repoint-then-remove avoids it.
4. **Terminal action (finding 9, D105.5).** Confirm archiving a zero-consumer template leaves the cards intact, and compare against delete.
5. **Certification and derived fields.** Confirm whether reusing an existing template as the survivor (no edit) avoids the `EXPIRED` flip that any edit triggers (#6 finding, VERIFIED-LIVE), so an untouched survivor keeps its certification.

If 1 fails, rewrite the plan around D105.2 option 2 before any UI work.

## Implementation plan (provisional)

Ordered, but gated on the decisions and live checks above.

0. **Live checks** (above). Settle D105.2.
1. **Prerequisites.** #6 has landed (so `searchFunctionsPage`, the bulk-expression read, `toBeastModeUpdateEntry`, `describeBeastModeUpdateError`, `SqlBlock.identifiers` exist), along with beta 1.2, 1.3, 1.6.
2. **`src/services/consolidateCardBeastModes.js`** (new): `scanDuplicateCardBeastModes`, `planConsolidation`, `applyConsolidation`. Reuse-only (see Design); no new batch/retry/journal/lock code.
3. **`src/services/functions.js` / `cards.js`**: add only the repoint write helper the probe settles (likely a card-definition update in `cards.js`), exported and documented. No change to existing save paths.
4. **`src/components/buttons/ConsolidateCardBeastModes.jsx`** (new), same shape as `ReplaceBeastModeColumns.jsx`.
5. **`src/utils/availableActions.js`**: add `consolidateCardBeastModes` for datasets (not data models) and `CARD` (D105.3), gated `content.card.edit` or `content.admin`.
6. **`src/components/ActionButtons.jsx`**: render the button behind `availableActions.has('consolidateCardBeastModes')`, near the other Beast Mode tools.
7. **`src/components/views/ConsolidateCardBeastModesView.jsx`** (new): scan/review/confirm/apply/results, `DataList` grouped by duplicate set, `SqlBlock` for the shared formula, `HoldToConfirmButton`, `useRunLock`, and (D105.6) `createRunJournal`. Register in `src/sidepanel/App.jsx`.
8. **Recent Runs** (if journaling): add the `consolidateCardBeastModes` label and an Excel row mapper (DataSet, Name, Survivor, Repointed Cards, Removed IDs, Outcome).
9. **Docs**: `docs/RELEASE_NOTES.md` WIP bullet; the 1.6 lock table and 1.2 callers table if the write phase warrants a row; `store-listing/STORE_LISTING.txt` at release.
10. **Lint**: `npx eslint --no-warn-ignored` on every touched file.

## Edge cases and risks

- **Card-definition rewrite risk.** Repointing edits a whole card definition, heavier and riskier than #6's template-only edits. The fresh read before write, the atomic per-card save, and the run record are the guards; the live probe (check 2) de-risks the write body first.
- **Drill Beast Modes.** A card-level Beast Mode can be saved to a drill (`dr:<drillId>:<rootId>`); `beastModeSaveTarget` handles it. Group under the root card and flag it, per #6's drill handling.
- **Partial groups.** If some but not all consumers in a group can be repointed (a locked card, a permission failure), do not remove any template in that group; report it as partially consolidated so no card is left pointing at a removed Beast Mode.
- **Certification.** Reusing an untouched survivor should preserve certification (live check 5); a promote or any edit flips it to `EXPIRED` (#6 VERIFIED-LIVE), so certified/requested groups are opt-in with a hold.
- **"Same name, different formula" and "same formula, different name."** Neither is a duplicate under D105.1; both are left alone. The review can note them informationally if useful, but they are out of scope.
- **Cross-dataset name+formula.** Informational only; not merged (D105.4).
- **Concurrent edits.** Fresh read of each template and each card definition before writing; a changed member is skipped and reported, matching #6's 1.4/D2 pattern.
- **No Undo.** Archiving (D105.5) is reversible, and the run record keeps each removed template's formula; a hard delete would not be. This is part of why archive is recommended.

## Dependencies and landing order

#105 is downstream of everything in [open-issues-plan.md](open-issues-plan.md)'s landing order:

- It builds on **#6**'s `searchFunctionsPage`, bulk-expression read, `toBeastModeUpdateEntry`, `describeBeastModeUpdateError`, and `SqlBlock.identifiers`, and on the same beta phases #6 waits for: **1.2** (`batchWithFallback`, `withRetry`), **1.3** (`createRunJournal`, Recent Runs), **1.6** (`useRunLock`). So it lands **after #6**, which itself lands after 1.2/1.3/1.6.
- It shares the **DX.3 / D6.4 rights gate** (`content.card.edit` or `content.admin`) with the other card and Beast Mode write tools, and the **hold constants** (`HOLD_DURATION_BULK`, `HOLD_DURATION_FULL`).
- It introduces **no new shared infrastructure**; it is purely a consumer. The one genuinely new thing it needs, a card-definition repoint write, is local to it (step 3) and settled by a live probe first.

It shares nothing with #8, #9, #10, #43, or #80 beyond the common Beast Mode and hold plumbing, so it does not block or reorder them.

## Appendix: writes made on domo.domo.com during planning

**None.** No live calls were made for this plan. Every API claim here is tagged VERIFIED-CODE (from `src/`), VERIFIED-LIVE (carried over from the #6 plan's probes), SPEC-ONLY, or INFERRED/NEEDS-LIVE-CHECK. The scratch-probe writes listed in [Live verification required](#live-verification-required-before-build) have not been performed; they are what must happen before build, and will be logged here when they are.
