/**
 * Subpath host entry (`dsh-session-manager/query`).
 *
 * Provides the concrete `ctx.sessionQuery` backend (`WorkspaceSessionQueryEngine`)
 * with workspace-scoped Schema v1 SQLite contentless FTS5 indexing running in
 * an isolated `worker_threads` single writer.
 */
import {
  WorkspaceSessionQueryEngine,
  WORKSPACE_SEARCH_ENGINE_TAG,
  getWorkspaceSearchController,
  type RollbackIndexHooks,
  type SessionReindexReason,
  type WorkspaceQueryEngineConfig,
  type WorkspaceSearchController,
} from './server/query/engine.ts'

export const name = 'session-manager-query'

export {
  WorkspaceSessionQueryEngine,
  WORKSPACE_SEARCH_ENGINE_TAG,
  getWorkspaceSearchController,
  type RollbackIndexHooks,
  type SessionReindexReason,
  type WorkspaceQueryEngineConfig,
  type WorkspaceSearchController,
}
export {
  DEFAULT_SNIPPET_CHARS,
  FTS_TOKENIZER_NAME,
  TOKENIZER_VERSION,
  buildBucketFtsMatchQuery,
  buildSnippet,
  parseSearchQuery,
  tokenizeForIndex,
  type BuiltSnippet,
  type FtsBucketColumn,
  type ParsedSearchQuery,
} from './server/query/tokenizer.ts'
export {
  SEARCH_SCHEMA_VERSION,
  SearchDatabase,
  getDatabaseFileSizes,
  openSearchDatabase,
  type JournalMode,
} from './server/query/db.ts'
export {
  QueryWorkerClient,
  WorkerRpcError,
  type QueryWorkerClientOptions,
} from './server/query/worker-client.ts'
export {
  SEARCH_CONFIG_DOMAIN_SPEC,
  WorkspaceIndexConfigStore,
  defaultWorkspaceIndexConfig,
  type FallbackConfigBackend,
} from './server/query/config-store.ts'

export default WorkspaceSessionQueryEngine
