---
description: Extension architecture, execution contexts, message flow, and core patterns
paths:
  - 'src/background.js'
  - 'src/contentScript.js'
  - 'src/sidepanel/**'
  - 'src/popup/**'
  - 'src/options/**'
  - 'src/services/**'
  - 'src/models/**'
  - 'src/utils/executeInPage.js'
  - 'package.json'
  - 'vite.config.js'
  - 'vendor/**'
---

# Extension Architecture

## Execution Contexts

Five contexts communicate via `chrome.runtime` message passing:

1. **Background Service Worker** (`src/background.js`) — Central relay, tab context cache (LRU, max 10 tabs), session storage persistence
2. **Content Script** (`src/contentScript.js`) — Injected into Domo pages, detects objects via DOM/URL, applies favicons
3. **Popup** (`src/popup/`) — Small UI on extension icon click
4. **Side Panel** (`src/sidepanel/`) — Persistent panel alongside Domo pages
5. **Options Page** (`src/options/`) — Full-page UI for settings, release notes, lineage viewer, activity log

## Message Flow

```
Content Script (detects page context via URL/DOM)
  → Background (caches context, enriches with API data)
  → Popup/Sidepanel (receives TAB_CONTEXT_UPDATED messages)
  → User triggers action
  → Services execute via executeInPage() in page context
```

**Key message types:** `DETECT_CONTEXT`, `GET_TAB_CONTEXT`, `RELEASE_NOTES_SEEN`, `TAB_CONTEXT_UPDATED`

## Instance Identity (hosted vs internal)

An instance is identified by one string, the **instance key**, which doubles as a storage key
(`perInstance` settings, `sidepanelData_{windowId}_{instance}`, the background's per-instance user cache):

|        | key                    | label                  |
| ------ | ---------------------- | ---------------------- |
| hosted | `acme`                 | `acme.domo.com`        |
| local  | `dev.localhost:9128`   | `dev.localhost:9128`   |
| rig    | `bcindrich.domorig.io` | `bcindrich.domorig.io` |

Local and rig hosts are the two **internal** families: Domo-only, and behind one optional permission.

`src/utils/instance.js` is the only place that classifies a host or converts between key, label, and origin.
Nothing else should test hostnames with its own regex. `detectCurrentObject` is the one exception: it is
stringified and injected, so it carries an inlined copy of the host check.

**Never rebuild an origin from an instance key.** A local instance is served over http on an arbitrary port
(`PORT` env var), so use the exact `DomoContext.origin` or `DomoObject.baseUrl` that detection captured.
`instanceOriginFromKey()` exists only for the few paths where a bare key round-trips through storage.

Internal support is an **optional** host permission (`*://*.localhost/*` plus `*://*.domorig.io/*`, requested
and revoked as a unit), off by default so the install-time warning is unchanged for store users. See
`src/utils/internalInstance.js`: because it is optional, the content script for those hosts is registered at
runtime instead of declared in the manifest. A `*.localhost` host also only _looks_ like Domo, so
`confirmDomoTab()` in `background.js` probes the page for `window.bootstrap` and caches positive verdicts per
origin in `chrome.storage.session`. A rig host skips the probe: `domorig.io` is Domo's own domain.

**Never assume the browser will keep the extension off an internal host.** `activeTab` grants host access,
`chrome.scripting` included, to whatever tab the user invokes the extension on, and invoking a keyboard command
counts as invoking it. The permission must therefore be checked in code. Three places do it, and new code
touching a page needs to respect one of them:

- `canActOnHost()` (`utils/internalInstance.js`) gates `executeInPage()` / `executeInAllFrames()`, which covers
  every service and action. Anything reaching a page through `executeInPage` is already safe.
- `confirmDomoTab()` checks it before the probe **and** before the verified-origin cache, so revoking takes
  effect at once and a cached verdict can never grant access.
- `isActionableDomoUrl()` in `background.js` gates the synchronous tab handling (title management,
  content-script injection, the tab-iteration loops) on `internalAccessGranted`, a cached mirror of the
  permission. That flag is only a fast pre-filter; the two checks above re-read the real permission, so a stale
  `true` cannot grant access.

Code that calls `chrome.scripting` **directly** rather than through `executeInPage` (the title helpers,
`utils/copyToClipboard.js`) has to gate itself; that is what made the first version of this leak.

A blocked local tab is not reported as "not a Domo instance". `blockedLocalInstance()` rides along on
`GET_TAB_CONTEXT` and `TAB_CONTEXT_UPDATED`, and `ContextFooter` turns it into a prompt with an inline
"Enable Local Instances" button, so the opt-in is reachable without visiting the options page. Requesting an
optional permission needs a live user gesture, so it runs straight off the click; Chrome's dialog can dismiss
the popup before the promise settles, which is harmless because the background's `permissions.onAdded` listener
does the registration and re-detects local tabs either way.

## Core Models

- **DomoContext** (`src/models/DomoContext.js`) — Tab's full context (tabId, URL, instance, origin, detected object). Serializable via `toJSON()`/`fromJSON()`.
- **DomoObject** (`src/models/DomoObject.js`): a Domo object (card, page, dataset, etc.) with ID, type, metadata, URL. Methods: `buildUrl()`, `navigateTo()`, `getParent()`, `toJSON()`, `fromJSON()`.
- **DomoObjectType** (`src/models/DomoObjectType.js`) — Registry of ~100+ types with URL patterns, ID validation, API configs. Each type has: `id`, `name`, `urlPath`, `idPattern`, `extractConfig`, `api`, `parents`.

## Executing Code in Page Context

**Critical pattern:** Background, popup, and sidepanel run in isolated contexts (no page access). Services must use `executeInPage()` to run in the MAIN world with Domo's auth:

```javascript
import { executeInPage } from '@/utils/executeInPage';

const result = await executeInPage(
  async (id) => {
    // Runs in the MAIN world, with the page's auth cookies
    const response = await fetch(`/api/endpoint/${id}`);
    if (!response.ok) {
      const error = new Error(`Failed to fetch ${id}: HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  },
  [id],
  tabId // Optional, defaults to active tab
);
```

**Rules:**

- Functions are serialized by source, so no closure variables and no imports
- Pass all needed data as arguments
- **Throwing inside the injected function works.** The thrown error reaches the caller as an `Error` with the same `message`, `name`, `status`, and `retryAfter`. Set `error.status = response.status` when throwing on a failed fetch, so callers (and retries) can branch on it, and `error.retryAfter = response.headers.get('Retry-After')` on a path that may be retried, since the header is only readable in the page.
- Returning a structured `{ ok, error }` result and throwing in the outer function also works. Existing services that do this can stay as they are.
- A function that returns nothing comes back as `undefined`; a real `null` comes back as `null`.

**How errors get back (the envelope).** Chrome reports any throw or rejection inside an injected function as `{ result: null }` with no `error`, so on its own a failed call is indistinguishable from `return null`. `executeInPage` therefore never injects `func` directly. It injects a fixed runner, `runInPage(source, args)`, which evals `func.toString()` in the page and returns `{ __dtk: 'ok', value }` or `{ __dtk: 'error', message, name, retryAfter, status }`, and unpacks that on the extension side. `executeInAllFrames` does the same per frame, logging and skipping frames that threw so one restricted iframe does not drop the rest.

- The eval runs in the MAIN world, so the Domo page's CSP governs it, not the extension's. If an instance ever forbids eval, the runner returns `{ __dtk: 'evalBlocked' }`, the origin is remembered, and calls fall back to injecting `func` directly with a one-time console warning. In that fallback, throws are swallowed again.
- Do not try to fix this by overriding `func.toString` or by wrapping `func` in a closure. Chrome serializes with the built-in `Function.prototype.toString`, and a closure's captured `func` is lost in serialization.
- **A literal NUL byte anywhere in an injected function's source** makes `chrome.scripting.executeScript` fail before the function runs, so no envelope comes back and `executeInPage` throws "No result from script execution". Write NUL as the `\u0000` escape (see `migrateDownstreamContent.js`).
- The dev-mode path (no `chrome.scripting`, on the `/dev-*` routes) calls `func` directly, so throws always propagated there. That is why this bug never showed on the dev routes.

## Retries, Pools, and Bulk Fallback

Page-side code cannot import, so these utilities only work extension-side, wrapping whole `executeInPage` calls:

- **`withRetry(fn, { profile })`** (`utils/retry.js`): nothing retries by default, so every call names a profile. `RETRY_SAFE` retries 429, 502, 503, 504 and network errors, for GETs and idempotent writes (full-replace PUTs, owner and share calls). `RETRY_REJECTED` retries only 429, for writes that create something or are not repeatable (dataflow PUTs, Beast Mode creates, alert moves). A retry repeats the **whole** injected function, so the profile has to suit every request inside it. A 429 pushes out a shared backoff gate that every `withRetry` call waits on. Result-returning injected functions pass `getFailure: getResultFailure` and carry `status`, `retryAfter`, and (on a caught network error) `name` in their failure result.
- **`promisePool(tasks, { concurrency })`** (`utils/promisePool.js`): use it instead of a hand-rolled worker loop. Results come back settled, in input order.
- **`batchWithFallback(items, { chunkSize, sendBatch, sendOne })`** (`utils/batchWithFallback.js`): bulk writes chunk extension-side, so a chunk Domo refuses with a definite 4xx is resent one item at a time and the bad item is reported alone. `summarizeOutcomes` folds the outcomes into the `{ errors, failed, succeeded }` shape the transfer logs read. `requestInPage` (`utils/requestInPage.js`) sends one JSON request per injection for these sends; `swapOwnersInChunks` (`utils/ownerSwap.js`) covers the add-owner-then-remove-owner pair.

## Services Pattern

Services in `src/services/` follow this pattern:

1. Accept parameters including `tabId` or `inPageContext` flag
2. Use `executeInPage()` to run API calls in page context
3. Return structured data or throw errors
4. Handle both current object (throw on error) and related objects (return null on error)

## Context Detection Flow

1. **Trigger:** URL change, tab activation, history state update, or modal detection
2. **Background** injects detection via `executeInPage(detectCurrentObject, [])`
3. **Detection** extracts object type + ID from URL via `DomoObjectType.extractObjectId()`
4. **Enrichment** fetches details from API via `fetchObjectDetailsInPage()`
5. **Caching** stores in background's `tabContexts` Map + session storage
6. **Broadcast** sends `TAB_CONTEXT_UPDATED` to content script and extension pages
7. **Async loading** (non-blocking): fetch child pages and cards in background

## Parent Resolution

Some types require a parent ID for URLs or API calls:

- **URL parent:** DATA_APP_VIEW needs parent DATA_APP ID (`/app-studio/{parent}/pages/{id}`)
- **Resolution order:** Check `parentId` → `extractParentId()` from URL → API lookup (`getAppStudioPageParent()` or `getDrillParentCardId()`)

## Background Service Worker

- **Session persistence:** Tab contexts saved to `chrome.storage.session` on updates
- **LRU eviction:** Max 10 cached tabs, oldest evicted when full
- **Context enrichment:** Async loading of child pages and cards (non-blocking)
- **Title updates:** Automatically updates tab title from object name
- **Favicon tracking:** Content script applies favicon rules on page load/navigation

## Object Type Detection

Content script detects objects via:

1. **URL patterns:** Most types detected by URL structure (e.g., `/page/123`)
2. **Modal detection:** Card modals detected via MutationObserver watching for `.card-details-modal`
3. **ID extraction:** Uses `extractConfig` with keyword/offset or fromEnd patterns

## Clipboard Navigation

- Activated on button click (Navigate button in popup/sidepanel), not passive monitoring
- Reads clipboard via `navigator.clipboard.readText()` in popup/sidepanel context
- Validates clipboard contains Domo object ID (numeric or UUID)
- Identifies object type, fetches metadata, navigates to object's URL

## Action Buttons — Button Component Gating

Action button components in `src/components/buttons/` (e.g., `GetCardPages`, `GetCards`, `DeleteCurrentObject`) are gated by `getAvailableActions()` in `src/components/ActionButtons.jsx`. **A button component will not render in the expandable section unless its action is in the set returned by `getAvailableActions()` for the current object's `typeId`.**

When adding support for a new `DomoObjectType` to any button component, immediately check `getAvailableActions()` and add the type to the relevant action set. This applies even to always-visible buttons that self-manage their disabled state — verify the full render path so the button actually shows up.

## Configuration Files

- **vite.config.js** — Dev server on port 31573, path alias `@/` → `src/`, CRXJS plugin
- **manifest.config.js** — Chrome extension manifest v3 with permissions, content scripts, side panel
- **.prettierrc** — Code formatting rules (single quotes, no trailing commas)
- **src/assets/global.css** — Tailwind and global styles, theme colors in OKLch

## External Dependency Wiring

Two dependencies come from outside npm, wired differently for different reasons.
Neither requires an npm publish, and neither needs a sibling checkout.

### `domo-codeengine-manifest` (git tag)

```json
"domo-codeengine-manifest": "brycewc/domo-codeengine-manifest#tag=v0.1.0"
```

The JSDoc-to-manifest pipeline behind `GeneratePackageDefinitionFromJSDocView`
and `src/utils/ceContractDiff.js`. It lives in its own public repo because the
`brycewc/domo-codeengine-sync` GitHub Action consumes the same code, and the
extension and the Action have to agree on the manifest format. Resolving it from
a git tag preserves that single source without publishing to npm. `yarn.lock`
pins the resolved commit, so installs stay reproducible even if the tag moves.

**Iterating on it means re-tagging, not editing in place.** It installs into
`node_modules` as a real directory, so edits to a local clone are invisible here.
To work on both at once, temporarily switch the dep to
`portal:../domo-codeengine-manifest`, then tag the package repo and point back at
the new tag before committing. Never leave a `portal:../` path in a commit: it
resolves outside the repo, so it breaks every fresh clone, including forks.

### `react18-json-view` (vendored build)

```json
"react18-json-view": "portal:./vendor/react18-json-view"
```

A fork adding virtualization and a `scrollRef` prop, imported by five components
(`ContextFooter`, `DataflowInspector`, `ErrorAlert`, `ApiErrorsView`,
`ObjectDetailsView`). The fork cannot be a git dependency: Yarn infers a repo's
package manager from its lockfile, the fork carries only a `pnpm-lock.yaml`, and
Yarn 4 rejects that with `Assertion failed: Unsupported workflow`. Its built ES
output is therefore committed under `vendor/react18-json-view/`, which keeps the
path repo-relative and needs no build step and no sibling checkout.

Refresh steps and the exact source commit live in
`vendor/react18-json-view/README.md`. Two quirks worth knowing:

- The bare `dist` rule in `.gitignore` would otherwise swallow the vendored
  build, so `.gitignore` re-includes it explicitly. Git will not descend into an
  excluded directory, which is why the negation names the directory itself and
  not only its contents.
- The build carries two deliberate NUL bytes, a `'\0chunk\0'` delimiter in the
  fork's `chunkKey()`, which is why `file` reports it as `data`. They sit past
  git's 8000-byte binary heuristic, so git still diffs the file as text.

### Both are bundled, never resolved at runtime

Vite inlines both into the extension bundle, and `scripts/release.js` zips only
`dist/`. The packaged extension carries no `node_modules` and does no dependency
resolution, so neither dep reaches a user's browser as a dependency. Both stay
listed in `optimizeDeps.include` in `vite.config.js`; the comment there explains
which mid-session re-optimize each one prevents.
