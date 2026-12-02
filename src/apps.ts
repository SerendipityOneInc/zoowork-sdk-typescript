/** Project Key API. Wire types track Agent Apps public OpenAPI 0.2.1 and its manifest schema. */

export type AppJson = null | boolean | number | string | AppJson[] | AppFields
export type AppFields = { [key: string]: AppJson }
export type AppRole = 'viewer' | 'contributor' | 'editor' | 'owner'
export type AppCapability =
  | 'agent' | 'model' | 'db' | 'assets' | 'user' | 'comments' | 'downloads' | 'permissions'

export interface AppLimits {
  viewer_concurrent_runs?: number
  viewer_sends_per_minute?: number
  app_concurrent_runs?: number
  app_runs_per_day?: number
  viewer_models_per_minute?: number
  viewer_concurrent_models?: number
  app_models_per_day?: number
  /**
   * Caps paid tool calls in model follow-up steps, up to 20.
   * Native web search and fetch share a fixed limit of 20 calls per Agent run in v1.
   */
  paid_tool_calls_per_run?: number
}

export type AppCollectionRule = { read: AppRole; write: AppRole } & (
  | { scope: 'shared'; write_own?: true }
  | { scope: 'self'; write_own?: never }
)

export interface AppManifest {
  title: string
  contract: '0.1.0'
  capabilities: AppCapability[]
  db?: { collections: Record<string, AppCollectionRule> }
  assets?: { upload?: 'editor' | 'contributor'; scopes?: ('self' | 'shared')[] }
  agent?: {
    instructions: string
    model?: string
    tools?: ('web_search' | 'web_fetch' | 'app_db' | 'exec' | 'process' | 'read'
      | 'write' | 'edit' | 'apply_patch')[]
    skills?: string[]
    page_tools?: { name: string; description: string; input_schema: AppFields & { type: 'object' } }[]
    mcp?: {
      name: string
      url: string
      auth: { type: 'vault' }
      toolFilter?: string[]
    }[]
    vault_ids?: string[]
  }
  limits?: AppLimits
  backend?: { kind: 'none' }
}

export interface AppRecord {
  app_id: string
  title: string
  audience: 'private' | 'members' | 'org'
  status: 'provisioning' | 'ready' | 'failed' | 'deleted' | 'taken_down'
  live_version: number | null
  owner_uid?: string
  project_id?: string
  head_version?: number
  runtime_agent_id?: string
  viewer_session_count?: number
  limits?: AppLimits
  last_published_at?: string
  [key: string]: unknown
}

export interface AppVersion {
  version: number
  op: 'publish' | 'restore'
  created_at: string
  ever_live: boolean
  manifest: AppManifest
  file_count: number
  total_bytes: number
  restored_from?: number
  [key: string]: unknown
}

export type AppUpdateInput =
  | { title: string; limits?: AppLimits }
  | { title?: string; limits: AppLimits }

export interface AppPageOptions {
  cursor?: string
  limit?: number
}

export interface AppPage<T> {
  items: T[]
  next_cursor: string | null
  [key: string]: unknown
}

export interface AppCommentOptions extends AppPageOptions {
  version?: number
}

export interface AppComment {
  comment_id: string
  author: string
  text: string
  created_at: string
  [key: string]: unknown
}

export interface AppCommentThread {
  thread_id: string
  version: number
  anchor?: string
  resolved: boolean
  comments: AppComment[]
  sent_to_agent_at?: string
  [key: string]: unknown
}

export interface AppPreviewSessionInput {
  external_user_id: string
  display_name?: string
  parent_origin?: string
  /** 60–900 seconds, default 900 for a preview. */
  ttl_seconds?: number
  version?: number
  comments_enabled?: boolean
}

export interface AppViewerSessionInput extends Omit<AppPreviewSessionInput, 'ttl_seconds'> {
  role: 'viewer' | 'contributor'
  /** 60–86,400 seconds, default 28,800 for a viewer. */
  ttl_seconds?: number
}

export interface AppSessionLink {
  viewer_session_id: string
  /** Includes a one-time redemption code. Keep it out of logs. */
  embed_url: string
  expires_at: string
  [key: string]: unknown
}

export interface AppAcknowledgement {
  ok: true
  [key: string]: unknown
}

export interface AppDocument {
  path: string
  data: AppFields
  rev: number
  created_by: string
  updated_by: string
  updated_at: string
  [key: string]: unknown
}

export interface AppDataQuery {
  collection: string
  where?: readonly { field: string; op: '==' | '<' | '<=' | '>' | '>='; value: AppJson }[]
  orderBy?: { field: string; direction?: 'asc' | 'desc' }
  limit?: number
  cursor?: string
}

export type AppDataWrite =
  | { op: 'set' | 'update'; path: string; data: AppFields }
  | { op: 'delete'; path: string; data?: never }

export interface AppWriteReceipt {
  path: string
  rev: number
  [key: string]: unknown
}

export interface AppBatchReceipt {
  results: AppWriteReceipt[]
  [key: string]: unknown
}

export interface AppDataApi {
  get(appId: string, collection: string, documentId: string): Promise<AppDocument>
  set(appId: string, path: string, data: AppFields, idempotencyKey: string): Promise<AppWriteReceipt>
  update(appId: string, path: string, data: AppFields, idempotencyKey: string): Promise<AppWriteReceipt>
  delete(appId: string, path: string, idempotencyKey: string): Promise<AppWriteReceipt>
  query(appId: string, input: AppDataQuery): Promise<AppPage<AppDocument>>
  batch(appId: string, writes: readonly AppDataWrite[], idempotencyKey: string): Promise<AppBatchReceipt>
}

/** Use on a trusted backend with a Project Key. Reuse the same key to retry the same write. */
export interface AppsApi {
  list(options?: AppPageOptions): Promise<AppPage<AppRecord>>
  get(appId: string): Promise<AppRecord>
  update(appId: string, input: AppUpdateInput, idempotencyKey: string): Promise<AppRecord>
  delete(appId: string, idempotencyKey: string): Promise<AppAcknowledgement>
  versions(appId: string, options?: AppPageOptions): Promise<AppPage<AppVersion>>
  restore(appId: string, version: number, idempotencyKey: string): Promise<AppRecord>
  goLive(appId: string, version: number, idempotencyKey: string): Promise<AppRecord>
  comments(appId: string, options?: AppCommentOptions): Promise<AppPage<AppCommentThread>>
  previewSessions: {
    create(appId: string, input: AppPreviewSessionInput, idempotencyKey: string): Promise<AppSessionLink>
  }
  viewerSessions: {
    create(appId: string, input: AppViewerSessionInput, idempotencyKey: string): Promise<AppSessionLink>
    /** Revokes either a viewer or a preview session. */
    revoke(appId: string, sessionId: string, idempotencyKey: string): Promise<AppAcknowledgement>
  }
  data: AppDataApi
}

type Request = <T>(
  path: string,
  options?: { method?: string; body?: string; headers?: Record<string, string> },
) => Promise<T>
type QueryString = (params: Record<string, string | number | undefined>) => string

function documentSegment(value: string): string {
  if (!value || value === '.' || value === '..' || /[/\\]|%(?:2f|5c)/i.test(value)) {
    throw new TypeError('Expected a single app document path segment')
  }
  return encodeURIComponent(value)
}

/** @internal */
export function createAppsApi(
  json: Request,
  query: QueryString,
  writeHeaders: (key: string) => Record<string, string>,
): AppsApi {
  const app = (id: string) => `/apps/${encodeURIComponent(id)}`
  const write = <T>(path: string, key: string, body?: object): Promise<T> =>
    json(path, {
      method: 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: writeHeaders(key),
    })

  return {
    list: ({ cursor, limit } = {}) => json(`/apps${query({ cursor, limit })}`),
    get: (id) => json(app(id)),
    update: (id, input, key) => write(`${app(id)}/update`, key, input),
    delete: (id, key) => write(`${app(id)}/delete`, key),
    versions: (id, { cursor, limit } = {}) => json(`${app(id)}/versions${query({ cursor, limit })}`),
    restore: (id, version, key) => write(`${app(id)}/restore`, key, { version }),
    goLive: (id, version, key) => write(`${app(id)}/go-live`, key, { version }),
    comments: (id, { cursor, limit, version } = {}) =>
      json(`${app(id)}/comments${query({ cursor, limit, version })}`),
    previewSessions: {
      create: (id, input, key) => write(`${app(id)}/preview-sessions`, key, input),
    },
    viewerSessions: {
      create: (id, input, key) => write(`${app(id)}/viewer-sessions`, key, input),
      revoke: (id, sessionId, key) =>
        write(`${app(id)}/viewer-sessions/${encodeURIComponent(sessionId)}/revoke`, key),
    },
    data: {
      get: (id, collection, documentId) => json(
        `${app(id)}/data/docs/${documentSegment(collection)}/${documentSegment(documentId)}`,
      ),
      set: (id, path, data, key) => write(`${app(id)}/data/set`, key, { path, data }),
      update: (id, path, data, key) => write(`${app(id)}/data/update`, key, { path, data }),
      delete: (id, path, key) => write(`${app(id)}/data/delete`, key, { path }),
      query: (id, input) => json(`${app(id)}/data/query`, { method: 'POST', body: JSON.stringify(input) }),
      batch: (id, writes, key) => write(`${app(id)}/data/batch`, key, { writes }),
    },
  }
}
