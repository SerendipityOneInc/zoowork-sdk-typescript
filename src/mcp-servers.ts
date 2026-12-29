import type { McpToolPermission, McpToolPermissionOverride } from './client.js'

export interface RegisteredMcpReference {
  type: 'registered'
  server_id: string
  name?: never
  url?: never
  transport?: never
  credential?: never
  auth?: never
  toolFilter?: never
  context?: never
  exposure?: 'direct' | 'deferred'
  permission?: McpToolPermission
  tools?: Record<string, McpToolPermissionOverride>
}

export type McpRegistrationStatus = 'draft' | 'active' | 'disabled' | 'retired'

export type McpRegistrationToolInput =
  | { name: string; access: 'read'; confirmation?: boolean }
  | { name: string; access: 'write'; confirmation: boolean }

export interface McpRegistrationCreate {
  display_name: string
  description?: string
  upstream: { url: string }
  tools: McpRegistrationToolInput[]
  reason?: string
}

export interface McpRegistrationAction { revision: number; reason?: string }

type McpRegistrationChanges = Omit<McpRegistrationCreate, 'reason'>
export type McpRegistrationUpdate = McpRegistrationAction & Partial<McpRegistrationChanges> & {
  [Field in keyof McpRegistrationChanges]-?: Required<Pick<McpRegistrationChanges, Field>>
}[keyof McpRegistrationChanges]

export interface McpRegistration {
  server_id: string
  scope: { domain: 'platform'; organization_id: string; project_id: string }
  display_name: string
  description: string
  upstream: { url: string }
  tools: Array<{ name: string; access: 'read' | 'write'; confirmation: boolean }>
  status: McpRegistrationStatus
  revision: number
  enable_pending: boolean
  last_error: { code: string; detail: string; retryable: boolean } | null
  created_by: { type: 'project_api_key'; id: string }
  created_at: string
  updated_at: string
  [field: string]: unknown
}

export interface McpRegistrationPage<T> { items: T[]; next_cursor: string | null }
export interface McpRegistrationPageOptions { cursor?: string; limit?: number }
export interface McpToolRefresh { revision: number; added: string[]; removed: string[] }

type McpAuditState = { revision: number; status: McpRegistrationStatus; enable_pending: boolean; record_digest: string }
export interface McpRegistrationAuditEvent {
  event_id: string
  at: string
  correlation_id: string
  actor: { type: 'project_api_key' | 'system'; id: string }
  requested_by: { type: 'project_api_key'; id: string } | null
  scope: McpRegistration['scope']
  server_id: string
  ticket_id: null
  action: 'create' | 'update' | 'refresh_tools' | 'enable_requested' | 'enable_result' | 'disable' | 'retire'
  reason: string
  changed_fields: string[]
  before: McpAuditState | null
  after: McpAuditState | null
  outcome: 'accepted' | 'succeeded' | 'failed' | 'superseded'
  error_code: string | null
  [field: string]: unknown
}

export type McpUsageGroupBy = 'day' | 'server' | 'tool' | 'agent'

/** Filters for {@link McpServersApi.usage}. Dates are UTC, `YYYY-MM-DD` and inclusive. */
export interface McpUsageOptions {
  /** Defaults to 30 days ending at `endDate`. The range can cover at most 90 days. */
  startDate?: string
  /** Defaults to today. */
  endDate?: string
  serverId?: string
  agentId?: string
  /** Defaults to `day`. */
  groupBy?: McpUsageGroupBy
}

export interface McpUsageMetrics {
  calls: number
  errors: number
  avg_duration_ms: number | null
  p95_duration_ms: number | null
}

/** One group. Only the keys of the requested `group_by` are present. */
export interface McpUsageItem extends McpUsageMetrics {
  date?: string
  server_id?: string
  display_name?: string | null
  tool?: string | null
  agent_id?: string | null
  [field: string]: unknown
}

export interface McpUsage {
  start_date: string
  end_date: string
  group_by: McpUsageGroupBy
  total: McpUsageMetrics
  items: McpUsageItem[]
  /** True when more groups exist than `items` holds. `total` still covers every call. */
  truncated: boolean
  [field: string]: unknown
}

export interface McpServersApi {
  create(input: McpRegistrationCreate, idempotencyKey?: string): Promise<McpRegistration>
  list(options?: McpRegistrationPageOptions & { status?: McpRegistrationStatus }): Promise<McpRegistrationPage<McpRegistration>>
  get(serverId: string): Promise<McpRegistration>
  update(serverId: string, input: McpRegistrationUpdate, idempotencyKey?: string): Promise<McpRegistration>
  refreshTools(serverId: string, input: McpRegistrationAction, idempotencyKey?: string): Promise<McpToolRefresh>
  enable(serverId: string, input: McpRegistrationAction, idempotencyKey?: string): Promise<McpRegistration>
  disable(serverId: string, input: McpRegistrationAction, idempotencyKey?: string): Promise<McpRegistration>
  retire(serverId: string, input: McpRegistrationAction, idempotencyKey?: string): Promise<McpRegistration>
  auditEvents(serverId: string, options?: McpRegistrationPageOptions): Promise<McpRegistrationPage<McpRegistrationAuditEvent>>
  /**
   * Calls to the project's registered MCP servers. For monitoring, not billing or reconciliation.
   * A deployment without usage data fails with HTTP 501 `usage_not_supported`.
   */
  usage(options?: McpUsageOptions): Promise<McpUsage>
}

const BASE = '/mcp/servers'

export function createMcpServersApi(
  json: <T>(path: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => Promise<T>,
  query: (values: Record<string, string | number | undefined>) => string,
): McpServersApi {
  const path = (id: string) => BASE + '/' + encodeURIComponent(id)
  const write = <T>(method: string, url: string, input?: object, key?: string) =>
    json<T>(url, {
      method,
      ...(input !== undefined && { body: JSON.stringify(input) }),
      ...(key !== undefined && { headers: { 'Idempotency-Key': key } }),
    })
  return {
    create: (input, key) => write('POST', BASE, input, key),
    list: ({ cursor, limit, status } = {}) => json(BASE + query({ cursor, limit, status })),
    get: (id) => json(path(id)),
    update: (id, input, key) => write('PATCH', path(id), input, key),
    refreshTools: (id, input, key) => write('POST', path(id) + ':refresh_tools', input, key),
    enable: (id, input, key) => write('POST', path(id) + ':enable', input, key),
    disable: (id, input, key) => write('POST', path(id) + ':disable', input, key),
    retire: (id, { revision, reason }, key) => write('DELETE', path(id) + query({ revision, reason }), undefined, key),
    auditEvents: (id, { cursor, limit } = {}) => json(path(id) + '/audit_events' + query({ cursor, limit })),
    usage: ({ startDate, endDate, serverId, agentId, groupBy } = {}) => json('/mcp/usage' + query({
      start_date: startDate, end_date: endDate, server_id: serverId, agent_id: agentId, group_by: groupBy,
    })),
  }
}
