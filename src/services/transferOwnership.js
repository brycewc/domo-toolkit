import { promisePool } from '@/utils/promisePool';

import { getOwnedAccounts, transferAccounts } from './accounts';
import { getOwnedAiModels, transferAiModels } from './aiModels';
import { getOwnedAiProjects, transferAiProjects } from './aiProjects';
import { getOwnedAlerts, transferAlerts } from './alerts';
import { getOwnedAppDbCollections, transferAppDbCollections } from './appDb';
import {
  getOwnedApprovals,
  getOwnedApprovalTemplates,
  getOwnedCertificationProcesses,
  transferApprovals,
  transferApprovalTemplates,
  transferCertificationProcesses
} from './approvals';
import { getOwnedAppStudioApps, getOwnedWorksheets, transferAppStudioApps, transferWorksheets } from './appStudio';
import { getOwnedCards, transferCards } from './cards';
import { getOwnedCodeEnginePackages, transferCodeEnginePackages } from './codeEngine';
import { getOwnedDataflows, transferDataflows } from './dataflows';
import { getOwnedDatasets, transferDatasets } from './datasets';
import { getOwnedFilesets, transferFilesets } from './filesets';
import { getOwnedFunctions, transferFunctions } from './functions';
import { getOwnedGoals, transferGoals } from './goals';
import { getOwnedGovernanceToolkitJobs, transferGovernanceToolkitJobs } from './governanceToolkit';
import { getOwnedGroups, transferGroups } from './groups';
import { getOwnedJupyterWorkspaces, transferJupyterWorkspaces } from './jupyterWorkspaces';
import { getOwnedMetrics, transferMetrics } from './metrics';
import { getOwnedPages, transferPages } from './pages';
import { getOwnedProjectsAndTasks, transferProjectsAndTasks } from './projects';
import { getOwnedPublications, transferPublications } from './publications';
import { getOwnedReports, transferReports } from './reportBuilder';
import { getOwnedRepositories, transferRepositories } from './sandbox';
import { getOwnedScheduledReports, transferScheduledReports } from './scheduledReports';
import { getOwnedSubscriptions, transferSubscriptions } from './subscriptions';
import {
  getOwnedTaskCenterQueues,
  getOwnedTaskCenterTasks,
  transferTaskCenterQueues,
  transferTaskCenterTasks
} from './taskCenter';
import { getOwnedWorkflows, transferWorkflows } from './workflows';
import { getOwnedWorkspaces, transferWorkspaces } from './workspaces';

/**
 * Registry of all transferable object types.
 * Each entry defines how to list and transfer ownership for that type.
 * Sorted alphabetically by key.
 */
export const TRANSFER_TYPES = [
  {
    getOwned: getOwnedAccounts,
    groupOwnable: true,
    key: 'accounts',
    label: 'Accounts',
    requiredAuthority: 'account.admin',
    transfer: transferAccounts
  },
  {
    getOwned: getOwnedAiModels,
    key: 'aiModels',
    label: 'AI Models',
    requiredAuthority: 'ai.services.admin',
    transfer: transferAiModels
  },
  {
    getOwned: getOwnedAiProjects,
    key: 'aiProjects',
    label: 'AI Projects',
    requiredAuthority: 'ai.services.admin',
    transfer: transferAiProjects
  },
  {
    getOwned: getOwnedAlerts,
    key: 'alerts',
    label: 'Alerts',
    requiredAuthority: 'alert.admin',
    transfer: transferAlerts
  },
  {
    getOwned: getOwnedAppStudioApps,
    groupOwnable: true,
    key: 'appStudioApps',
    label: 'App Studio Apps',
    requiredAuthority: 'content.admin',
    transfer: transferAppStudioApps
  },
  {
    getOwned: getOwnedAppDbCollections,
    key: 'appDbCollections',
    label: 'AppDB Collections',
    requiredAuthority: 'datastore.admin',
    transfer: transferAppDbCollections
  },
  {
    getOwned: getOwnedApprovals,
    key: 'approvals',
    label: 'Approvals',
    requiredAuthority: 'approvalcenter.admin',
    transfer: transferApprovals
  },
  {
    getOwned: getOwnedApprovalTemplates,
    key: 'approvalTemplates',
    label: 'Approval Templates',
    requiredAuthority: 'approvalcenter.admin',
    transfer: transferApprovalTemplates
  },
  {
    getOwned: getOwnedCards,
    groupOwnable: true,
    key: 'cards',
    label: 'Cards',
    requiredAuthority: 'content.admin',
    transfer: transferCards
  },
  {
    // No groupOwnable: the owner filter maps to an exact user id on the
    // template row, so a group can't own a certification process.
    getOwned: getOwnedCertificationProcesses,
    key: 'certificationProcesses',
    label: 'Certification Processes',
    requiredAuthority: 'certifiedcontent.admin',
    transfer: transferCertificationProcesses
  },
  {
    getOwned: getOwnedCodeEnginePackages,
    key: 'codeEnginePackages',
    label: 'Code Engine Packages',
    requiredAuthority: 'codeengine.package.admin',
    transfer: transferCodeEnginePackages
  },
  // {
  //   getOwned: getOwnedCustomApps,
  //   key: 'customApps',
  //   label: 'Custom App Designs',
  //   requiredAuthority: 'app.admin',
  //   transfer: transferCustomApps
  // }, Excluding for now because there is no server-side filtering and it takes forever to load
  {
    getOwned: getOwnedDataflows,
    key: 'dataflows',
    label: 'DataFlows',
    requiredAuthority: 'dataflow.admin',
    transfer: transferDataflows
  },
  {
    getOwned: getOwnedDatasets,
    groupOwnable: true,
    key: 'datasets',
    label: 'DataSets',
    requiredAuthority: 'dataset.admin',
    transfer: transferDatasets
  },
  {
    // No groupOwnable: the owner is a user id on the publication's owner row.
    // The transfer is a full publication update that re-runs as the new owner
    // and republishes, so it fails when they can't read the contents.
    getOwned: getOwnedPublications,
    key: 'publications',
    label: 'Domo Everywhere Publications',
    requiredAuthority: 'publish.publication.create',
    transfer: transferPublications
  },
  {
    getOwned: getOwnedSubscriptions,
    key: 'subscriptions',
    label: 'Domo Everywhere Subscriptions',
    requiredAuthority: 'publish.subscribers.manage',
    transfer: transferSubscriptions
  },
  {
    getOwned: getOwnedFilesets,
    key: 'filesets',
    label: 'Document Collections',
    requiredAuthority: 'fileset.admin',
    transfer: transferFilesets
  },
  {
    getOwned: getOwnedFunctions,
    key: 'functions',
    label: 'Functions (Beast Modes & Variables)',
    requiredAuthority: 'content.admin',
    transfer: transferFunctions
  },
  {
    getOwned: getOwnedGoals,
    groupOwnable: true,
    key: 'goals',
    label: 'Goals',
    requiredAuthority: 'goal.admin',
    transfer: transferGoals
  },
  {
    // No groupOwnable: the owner endpoint validates `ownerUserId` as a user.
    // Gated on the job admin authority rather than the `dataset.admin` the
    // transfer also accepts, because only it makes Domo list every job.
    getOwned: getOwnedGovernanceToolkitJobs,
    key: 'governanceToolkitJobs',
    label: 'Governance Toolkit Jobs',
    requiredAuthority: 'pipeline.executor.job.admin',
    transfer: transferGovernanceToolkitJobs
  },
  {
    getOwned: getOwnedGroups,
    groupOwnable: true,
    key: 'groups',
    label: 'Groups',
    requiredAuthority: 'group.admin',
    transfer: transferGroups
  },
  {
    getOwned: getOwnedJupyterWorkspaces,
    key: 'jupyterWorkspaces',
    label: 'Jupyter Workspaces',
    requiredAuthority: 'datascience.notebooks.admin',
    transfer: transferJupyterWorkspaces
  },
  {
    getOwned: getOwnedMetrics,
    key: 'metrics',
    label: 'Metrics',
    requiredAuthority: 'ai.services.admin',
    transfer: transferMetrics
  },
  {
    getOwned: getOwnedPages,
    groupOwnable: true,
    key: 'pages',
    label: 'Pages (Dashboards)',
    requiredAuthority: 'content.admin',
    transfer: transferPages
  },
  {
    getOwned: getOwnedProjectsAndTasks,
    key: 'projectsAndTasks',
    label: 'Projects & Tasks',
    requiredAuthority: 'tasks.admin',
    transfer: transferProjectsAndTasks
  },
  {
    // No groupOwnable: the owner-change endpoint validates the id is a real user,
    // so a report can't be handed to a group.
    getOwned: getOwnedReports,
    key: 'reports',
    label: 'Reports',
    requiredAuthority: 'content.admin',
    transfer: transferReports
  },
  {
    getOwned: getOwnedRepositories,
    key: 'repositories',
    label: 'Sandbox Repositories',
    requiredAuthority: 'versions.repository.admin',
    transfer: transferRepositories
  },
  {
    // No groupOwnable: the schedule's owner is a user id, and the update moves
    // the container view and notify schedule owners along with it.
    getOwned: getOwnedScheduledReports,
    key: 'scheduledReports',
    label: 'Scheduled Reports',
    requiredAuthority: 'content.admin',
    transfer: transferScheduledReports
  },
  {
    getOwned: getOwnedTaskCenterQueues,
    key: 'taskCenterQueues',
    label: 'Task Center Queues',
    requiredAuthority: 'queue.admin',
    transfer: transferTaskCenterQueues
  },
  {
    getOwned: getOwnedTaskCenterTasks,
    key: 'taskCenterTasks',
    label: 'Task Center Tasks',
    requiredAuthority: 'queue.admin',
    transfer: transferTaskCenterTasks
  },
  {
    getOwned: getOwnedWorkflows,
    key: 'workflows',
    label: 'Workflows',
    requiredAuthority: 'workflow.admin',
    transfer: transferWorkflows
  },
  {
    getOwned: getOwnedWorksheets,
    groupOwnable: true,
    key: 'worksheets',
    label: 'Worksheets',
    requiredAuthority: 'content.admin',
    transfer: transferWorksheets
  },
  {
    getOwned: getOwnedWorkspaces,
    groupOwnable: true,
    key: 'workspaces',
    label: 'Workspaces',
    requiredAuthority: 'workspace.admin',
    transfer: transferWorkspaces
  }
];

/**
 * Maps TRANSFER_TYPES keys to DomoObjectType ID strings for audit logging.
 * Unlike TYPE_KEY_TO_DOMO_TYPE in OwnershipView (which uses null for
 * non-navigable types to skip link construction), this map is complete so
 * every row in the transfer log has a type label.
 *
 * For projectsAndTasks, the log row builder should emit 'PROJECT' or 'TASK'
 * based on the item's subType rather than reading this map.
 */
export const TYPE_KEY_TO_LOG_TYPE = {
  accounts: 'ACCOUNT',
  aiModels: 'AI_MODEL',
  aiProjects: 'AI_PROJECT',
  alerts: 'ALERT',
  appDbCollections: 'MAGNUM_COLLECTION',
  approvals: 'APPROVAL',
  approvalTemplates: 'TEMPLATE',
  appStudioApps: 'DATA_APP',
  cards: 'CARD',
  certificationProcesses: 'CERTIFICATION_PROCESS',
  codeEnginePackages: 'CODEENGINE_PACKAGE',
  customApps: 'APP',
  dataflows: 'DATAFLOW_TYPE',
  datasets: 'DATA_SOURCE',
  filesets: 'FILESET',
  functions: 'BEAST_MODE_FORMULA',
  goals: 'GOAL',
  governanceToolkitJobs: 'EXECUTOR_JOB',
  groups: 'GROUP',
  jupyterWorkspaces: 'DATA_SCIENCE_NOTEBOOK',
  metrics: 'METRIC',
  pages: 'PAGE',
  projectsAndTasks: null,
  publications: 'PUBLICATION',
  reports: 'REPORT_BUILDER',
  repositories: 'REPOSITORY',
  scheduledReports: 'REPORT_SCHEDULE',
  subscriptions: 'SUBSCRIPTION',
  taskCenterQueues: 'HOPPER_QUEUE',
  taskCenterTasks: 'HOPPER_TASK',
  workflows: 'WORKFLOW_MODEL',
  workspaces: 'WORKSPACE'
};

/**
 * Count items in a raw owned-objects result, accounting for the nested
 * projectsAndTasks shape.
 *
 * @param {string} typeKey
 * @param {*} owned - Raw result from getOwned / getOwnedForTransfer
 * @returns {number}
 */
export function countOwned(typeKey, owned) {
  if (!owned) return 0;
  if (typeKey === 'projectsAndTasks') {
    return (owned.projects?.length || 0) + (owned.tasks?.length || 0);
  }
  return owned.length || 0;
}

/**
 * Flatten a raw owned-objects result into `[{id, name, subType?}, ...]` for
 * audit logging. projectsAndTasks gets `subType: 'Project' | 'Task'` so the
 * log row builder can emit accurate type labels.
 *
 * @param {string} typeKey
 * @param {*} owned - Raw result from getOwned / getOwnedForTransfer
 * @returns {Array<{id: any, name: string, subType?: string}>}
 */
export function flattenOwned(typeKey, owned) {
  if (!owned) return [];
  if (typeKey === 'projectsAndTasks') {
    return [
      ...(owned.projects || []).map((p) => ({ ...p, subType: 'Project' })),
      ...(owned.tasks || []).map((t) => ({ ...t, subType: 'Task' }))
    ];
  }
  return Array.isArray(owned) ? owned : [];
}

/**
 * Transfer all ownership from one user to another for selected types.
 * Runs up to four enabled types at once.
 *
 * @param {Object} params
 * @param {Set<string>} params.enabledTypes - Set of type keys to transfer
 * @param {Map<string, Set<string|number>>} [params.enabledItemIds] - Optional
 *   per-type allow-list of item IDs to transfer. When present for a type, the
 *   listed `owned` array is filtered to only those items before the transfer
 *   call. When absent for a type (or absent entirely), the whole type is
 *   transferred — preserves the original all-or-nothing semantics for callers
 *   that don't expose per-item selection.
 * @param {number} params.fromUserId - Source owner ID (user or group)
 * @param {'USER'|'GROUP'} [params.ownerType='USER'] - Owner type of the source
 *   and destination. USER→USER and GROUP→GROUP are the supported directions;
 *   the listing and transfer calls receive this so they target the right
 *   owner facet. Only the types flagged `groupOwnable` are ever transferred
 *   with `ownerType: 'GROUP'`.
 * @param {Function} params.onTypeProgress - Callback: ({ typeKey, status, count, result }) => void
 * @param {Object} [params.seededOwnedObjects] - Optional pre-fetched owned map
 *   keyed by type.key → raw result from getOwned. When present for a type that
 *   has no dedicated getOwnedForTransfer, Phase 1 is skipped. Types with
 *   getOwnedForTransfer always re-fetch via that variant even when seeded,
 *   since its result may differ from getOwned.
 * @param {number} params.tabId - Chrome tab ID
 * @param {number} params.toUserId - Destination owner ID (user or group)
 * @returns {Promise<Map<string, {count: number, errors: Array, failed: number, succeeded: number}>>}
 */
export async function transferAllOwnership({
  enabledItemIds,
  enabledTypes,
  fromUserId,
  onTypeProgress,
  ownerType = 'USER',
  seededOwnedObjects,
  tabId,
  toUserId
}) {
  const results = new Map();

  const transferTasks = TRANSFER_TYPES.filter((type) => enabledTypes.has(type.key)).map((type) => async () => {
    // Hoisted so the catch block can still emit a meaningful `attempted` list
    // when Phase 2 fails after Phase 1 succeeded.
    let owned;
    try {
      // Phase 1: List owned objects (or reuse seeded data when safe)
      const seed = !type.getOwnedForTransfer && seededOwnedObjects?.[type.key];

      if (seed) {
        owned = seed;
      } else {
        onTypeProgress?.({
          count: 0,
          status: 'listing',
          typeKey: type.key
        });
        const listOwned = type.getOwnedForTransfer || type.getOwned;
        owned = await listOwned(fromUserId, tabId, ownerType);
      }

      // Apply the per-item selection filter (if any) AFTER listing so it
      // works in both seeded and re-fetch paths. Items the user didn't pick
      // get dropped; items the user picked that aren't in the listed result
      // are silently skipped (no canonical owner record to operate on).
      const itemFilter = enabledItemIds?.get(type.key);
      if (itemFilter) {
        owned = filterOwnedToSelection(type.key, owned, itemFilter);
      }

      const count = countOwned(type.key, owned);

      if (count === 0) {
        const result = {
          attempted: [],
          count: 0,
          errors: [],
          failed: 0,
          succeeded: 0
        };
        results.set(type.key, result);
        onTypeProgress?.({
          count: 0,
          result,
          status: 'done',
          typeKey: type.key
        });
        return;
      }

      // Phase 2: Transfer ownership
      onTypeProgress?.({
        count,
        status: 'transferring',
        typeKey: type.key
      });

      let transferResult;

      // Handle special types with non-standard signatures. None of these are
      // groupOwnable, so they only ever run in the USER flow, but ownerType is
      // threaded through uniformly for consistency.
      if (type.key === 'projectsAndTasks') {
        transferResult = await type.transfer(owned, fromUserId, toUserId, tabId, ownerType);
      } else if (type.key === 'approvals') {
        // Approvals need the full objects (id + version)
        transferResult = await type.transfer(owned, fromUserId, toUserId, tabId, ownerType);
      } else if (type.key === 'taskCenterTasks') {
        // Tasks need the full objects (id + queueId)
        transferResult = await type.transfer(owned, fromUserId, toUserId, tabId, ownerType);
      } else if (type.key === 'governanceToolkitJobs') {
        // Jobs need the full objects (id + parentId, their application)
        transferResult = await type.transfer(owned, fromUserId, toUserId, tabId, ownerType);
      } else if (type.key === 'functions') {
        // Functions need the full objects: the bulk template update sends each
        // function's whole definition back with only its owner overridden.
        transferResult = await type.transfer(owned, fromUserId, toUserId, tabId, ownerType);
      } else {
        // Standard types: extract IDs and pass to transfer
        const ids = owned.map((o) => o.id);
        transferResult = await type.transfer(ids, fromUserId, toUserId, tabId, ownerType);
      }

      const result = {
        attempted: flattenOwned(type.key, owned),
        count,
        ...transferResult
      };
      results.set(type.key, result);
      onTypeProgress?.({
        count,
        result,
        status: 'done',
        typeKey: type.key
      });
    } catch (error) {
      const result = {
        attempted: flattenOwned(type.key, owned),
        count: 0,
        errors: [{ error: error.message, id: 'all' }],
        failed: 1,
        succeeded: 0
      };
      results.set(type.key, result);
      onTypeProgress?.({
        count: 0,
        result,
        status: 'error',
        typeKey: type.key
      });
    }
  });

  await promisePool(transferTasks, { concurrency: TRANSFER_TYPE_CONCURRENCY });

  return results;
}

/**
 * Filter a raw owned-objects result down to the items selected by the user.
 * Applied after Phase 1 (listing) so per-item selection works in both seeded
 * and getOwnedForTransfer paths.
 *
 * For projectsAndTasks, `selectedIds` carries composite keys
 * (`project-<id>` / `task-<id>`) so we can preserve the {projects, tasks}
 * shape the transfer functions expect. For other types, `selectedIds` carries
 * raw item IDs (numeric or string) and the result is a simple Array.filter.
 *
 * @param {string} typeKey
 * @param {*} owned - Raw result from getOwned / getOwnedForTransfer
 * @param {Set<string|number>} selectedIds
 * @returns {*} Same shape as input, filtered to selected items only
 */
function filterOwnedToSelection(typeKey, owned, selectedIds) {
  if (!owned) return owned;
  if (typeKey === 'projectsAndTasks') {
    return {
      projects: (owned.projects || []).filter((p) => selectedIds.has(`project-${p.id}`)),
      tasks: (owned.tasks || []).filter((t) => selectedIds.has(`task-${t.id}`))
    };
  }
  if (!Array.isArray(owned)) return owned;
  // The selection set is built from String(item.id), so coerce here too: types
  // whose getOwned returns numeric ids (groups, alerts, pages, …) would
  // otherwise miss every `has()` check, get filtered to empty, and be skipped
  // entirely (count 0) with no transfer request ever sent.
  return owned.filter((o) => selectedIds.has(String(o.id)));
}

const TRANSFER_TYPE_CONCURRENCY = 4;
