import type {
  CancelWorkspaceIndexResult,
  WorkspaceIndexSummary,
} from '../../types.ts'

export interface WorkspaceBatchTargets {
  enable: WorkspaceIndexSummary[]
  disable: WorkspaceIndexSummary[]
  rebuild: WorkspaceIndexSummary[]
  clear: WorkspaceIndexSummary[]
  cancel: WorkspaceIndexSummary[]
}

export interface WorkspaceBatchFailure {
  workspaceId: string
  error: unknown
}

export interface WorkspaceBatchResult {
  summaries: WorkspaceIndexSummary[]
  failures: WorkspaceBatchFailure[]
}

/**
 * Remove selected workspace IDs that are no longer present in `workspaces`.
 * Returns the original set instance when nothing changed.
 */
export function pruneSelectedWorkspaceIds(
  selected: Set<string>,
  workspaces: readonly WorkspaceIndexSummary[],
): Set<string> {
  if (selected.size === 0) return selected
  const available = new Set(workspaces.map((item) => item.workspaceId))
  let changed = false
  const next = new Set<string>()
  for (const id of selected) {
    if (available.has(id)) next.add(id)
    else changed = true
  }
  return changed ? next : selected
}

/**
 * Partition the selected workspaces into eligible target lists for each batch
 * index operation while preserving list order.
 */
export function getWorkspaceBatchTargets(
  workspaces: readonly WorkspaceIndexSummary[],
  selectedIds: ReadonlySet<string>,
): WorkspaceBatchTargets {
  const selected = workspaces.filter((workspace) =>
    selectedIds.has(workspace.workspaceId),
  )
  return {
    enable: selected.filter((workspace) => !workspace.enabled),
    disable: selected.filter((workspace) => workspace.enabled),
    rebuild: selected.filter((workspace) => workspace.enabled),
    clear: selected,
    cancel: selected.filter(
      (workspace) =>
        workspace.status === 'indexing' ||
        (workspace.activeTask !== null &&
          workspace.activeTask !== undefined &&
          workspace.activeTask.cancellable),
    ),
  }
}

/**
 * Resolve the updated workspace summary from a cancel response, falling back
 * to the row that initiated the request when the host could not re-read it.
 */
export function resolveCancelledWorkspace(
  result: CancelWorkspaceIndexResult,
  fallback: WorkspaceIndexSummary,
): WorkspaceIndexSummary {
  return result.workspace ?? fallback
}

/**
 * Collect fulfilled summaries and per-workspace failures from a settled batch
 * request list.
 */
export function summarizeWorkspaceBatchResults(
  targets: readonly WorkspaceIndexSummary[],
  results: readonly PromiseSettledResult<WorkspaceIndexSummary>[],
): WorkspaceBatchResult {
  const summaries: WorkspaceIndexSummary[] = []
  const failures: WorkspaceBatchFailure[] = []
  for (let i = 0; i < results.length; i += 1) {
    const result = results[i]
    const target = targets[i]
    if (result === undefined || target === undefined) continue
    if (result.status === 'fulfilled') {
      summaries.push(result.value)
    } else {
      failures.push({ workspaceId: target.workspaceId, error: result.reason })
    }
  }
  return { summaries, failures }
}
