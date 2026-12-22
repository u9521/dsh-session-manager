/**
 * Host half entry (`dsh-session-manager`).
 *
 * Wires format upgrade, legacy generation cleanup, archive deletion,
 * attachment cleanup, in-place rollback, model-side session search tools,
 * and the authenticated `/api/session-manager/*` HTTP routes.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection'
import { AgentDisposeTracker } from './server/core/agent-tracker.ts'
import { createSearchTaskProvider } from './server/core/search-task-adapter.ts'
import { PluginTaskHub } from './server/core/task-hub.ts'
import { ArchiveDeleteService } from './server/delete/delete-service.ts'
import { AttachmentCleanupService } from './server/attachments/attachment-service.ts'
import { RollbackService } from './server/rollback/rollback-service.ts'
import { registerRoutes } from './server/routes.ts'
import {
  SessionSearchToolsManager,
  type SessionSearchToolsService,
} from './server/tools/search-tools.ts'
import { OldGenerationService } from './server/upgrade/old-generations.ts'
import { UpgradeService } from './server/upgrade/upgrade-service.ts'

export * from './types.ts'
export * from './shared/format.ts'
export * from './shared/tree.ts'
export * from './server/errors.ts'
export * from './server/version.ts'
export * from './server/core/agent-tracker.ts'
export * from './server/core/stop-gate.ts'
export * from './server/core/task-hub.ts'
export * from './server/core/search-task-adapter.ts'
export * from './server/delete/delete-service.ts'
export * from './server/attachments/image-probe.ts'
export * from './server/rollback/index.ts'
export * from './server/attachments/reference-scanner.ts'
export * from './server/attachments/attachment-service.ts'
export * from './server/upgrade/metadata.ts'
export * from './server/upgrade/upgrade-service.ts'
export * from './server/upgrade/old-generations.ts'
export * from './server/tools/agent-registry.ts'
export * from './server/tools/policy-store.ts'
export * from './server/tools/search-tools.ts'
export * from './server/routes.ts'

export const name = 'session-manager'

/**
 * Required services. Optional services (`workspaceRegistry`, `agents`,
 * `sessionTitle`) are read through `ctx.get(...)`: Cordis 4 object-form
 * `inject` is intercept config, not a required/optional split.
 */
export const inject = [
  'connection',
  'sessionPersistence',
  'sessions',
  'sessionProjections',
]

/** Wire services and routes for the host half. */
export function apply(ctx: Context): void {
  const taskHub = new PluginTaskHub()
  taskHub.registerExternalProvider(createSearchTaskProvider(ctx))
  const oldGenerations = new OldGenerationService(ctx, { taskHub })
  const upgrade = new UpgradeService(ctx, {
    taskHub,
    onCompleted: () => {
      oldGenerations.invalidateScanCache()
    },
  })
  const agentTracker = new AgentDisposeTracker()
  agentTracker.install(ctx)
  const searchTools = new SessionSearchToolsManager(ctx)
  searchTools.start()
  const provide = (
    ctx as { provide?: (name: string, value: unknown) => unknown }
  ).provide
  if (typeof provide === 'function') {
    provide.call(ctx, 'sessionSearchTools', searchTools)
  } else {
    ;(
      ctx as { sessionSearchTools?: SessionSearchToolsService }
    ).sessionSearchTools = searchTools
  }
  const attachments = new AttachmentCleanupService(ctx, { taskHub })
  const onSessionsDeleted = async (ids: readonly string[]): Promise<void> => {
    attachments.invalidateScanCache()
    oldGenerations.invalidateScanCache()
    await searchTools.deleteSessionPolicies(ids)
  }
  const archiveDelete = new ArchiveDeleteService(ctx, {
    agentTracker,
    taskHub,
    onSessionsDeleted,
  })
  const rollback = new RollbackService(ctx, {
    agentTracker,
    taskHub,
    onSessionsDeleted,
  })
  ctx.effect(
    () => async () => {
      await upgrade.dispose()
      await taskHub.dispose()
    },
    'session-manager: task hub & upgrade service',
  )
  ctx.effect(
    () => async () => {
      await searchTools.dispose()
    },
    'session-manager: search tools',
  )
  registerRoutes(ctx, {
    upgrade,
    oldGenerations,
    archiveDelete,
    attachments,
    rollback,
    searchTools,
    taskHub,
  })
}
