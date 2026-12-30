import { createMcpServersApi, type McpServersApi, type RegisteredMcpReference } from './mcp-servers.js'
/**
 * ZooWork Managed Agents SDK — core client. Developer Preview.
 *
 * Create a Project API key at https://platform.zoowork.ai. Keep it server-side: never ship it in a browser or mobile bundle.
 *
 * IDs are opaque strings and unknown response fields must be ignored — both are
 * forward-compatibility rules, not suggestions. Errors surface an `error.type`; match on
 * that, never on the message text.
 */

import type {
  AgentRevisionDiff,
  AgentRevisionList,
  BuildAgentCreated,
  BuildAgentInput,
  BuildApply,
  BuildApplyOptions,
  BuildRun,
  BuildSession,
  BuildSummary,
  AgentInstallPreview,
  InstalledAgent,
  InstalledAgentPage,
  InstalledAgentQuery,
  InstalledAgentUpdateStatus,
  PublishBuildInput,
  PublishedBuild,
  ShareLink,
  ShareLinkCreated,
  UpdateInstalledAgentInput,
} from './build.js'
import { createAppsApi, type AppsApi } from './apps.js'
import { createDeveloperApi, type DeveloperApi } from './developer-api.js'
import { parseSSE, isObj } from './sse.js'
import { normalizeEvent, type SessionEvent } from './events.js'
import {
  createVaultApi,
  type SessionIsolation,
  type SessionVaultFields,
  type VaultApi,
  type VaultBinding,
} from './vault.js'

/**
 * The production API base URL — the default. You should not need to set this:
 * `ZOOWORK_BASE_URL` overrides it, and so does the `baseUrl` option, only when you
 * need to point at a different deployment.
 */
export const DEFAULT_BASE_URL = 'https://clawapi.ecap.gsmo.ai/service/v1'

function buildWriteHeaders(idempotencyKey: string): Record<string, string> {
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '') {
    throw new TypeError('idempotencyKey is required and must be a non-empty string')
  }
  return { 'Idempotency-Key': idempotencyKey.trim() }
}

/**
 * Read an environment variable without assuming a Node runtime.
 *
 * The SDK runs in Workers, Deno and browsers too, where `process` does not exist —
 * touching it unguarded is a ReferenceError, not `undefined`.
 */
function readEnv(name: string): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
  const value = proc?.env?.[name]
  return value === undefined || value === '' ? undefined : value
}

/**
 * Trailing `/` removed by scanning, not by `/\/+$/`. That regex retries at every start
 * position on a long run of slashes, which is quadratic and which CodeQL flags. Nothing
 * hostile can reach it — the input is the caller's own base URL — but one pass is simpler
 * than arguing with the scanner about it.
 */
function stripTrailingSlashes(url: string): string {
  let end = url.length
  while (end > 0 && url.charCodeAt(end - 1) === 47 /* '/' */) end--
  return end === url.length ? url : url.slice(0, end)
}

export type ZooworkAuth = { serviceToken: string } | { apiKey: string }

export interface ZooworkConfig {
  /**
   * Your Platform Project API key (`zwp_live_...`). Defaults to `ZOOWORK_API_KEY`.
   *
   * Server-side only: access is scoped to the selected Project. Authorize application users separately.
   */
  apiKey?: string
  /**
   * API base including the version prefix. Defaults to `ZOOWORK_BASE_URL`, then to
   * {@link DEFAULT_BASE_URL} (production). Set it only to point at a deployment other
   * than the production one.
   */
  baseUrl?: string
  /**
   * Advanced. `{ apiKey }` is equivalent to the top-level `apiKey` field. `{ serviceToken }`
   * selects a privileged deployment-internal credential and is not available to API-key
   * callers.
   */
  auth?: ZooworkAuth
  /** Injected fetch for edge runtimes/tests; defaults to globalThis.fetch. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
}

export interface AgentListParams {
  labels?: Record<string, string>
  /** Starting page, numbered from 1. The API fixes page size at 100. */
  page?: number
}

/** A single page. Iterating this object asynchronously continues through subsequent pages. */
export interface AgentPage extends AsyncIterable<AgentRecord> {
  /** Agents in this page only. */
  readonly data: AgentRecord[]
  readonly page: number
  readonly page_size: number
  readonly total: number
  /** Next numeric page to pass to listAgents, or null at the end. */
  readonly next_page: number | null
  hasNextPage(): boolean
  /** Fetch the next page with the same filters. Rejects when there is no next page. */
  getNextPage(): Promise<AgentPage>
  /** Iterate this and subsequent pages, fetching each only when needed. */
  iterPages(): AsyncIterableIterator<AgentPage>
}

/** Await one page, or use for-await directly to traverse all remaining agents. */
export interface AgentPagePromise extends Promise<AgentPage>, AsyncIterable<AgentRecord> {}

/** Statuses whose failure class tends to pass on its own: timeout, throttle, gateway. */
const RETRYABLE_STATUSES = new Set([408, 429, 502, 503, 504])

/** Bound on `ZooworkError.bodySnippet` — enough to keep a whole error envelope or the
 * opening of an HTML error page, small enough to log unconditionally. */
const BODY_SNIPPET_LIMIT = 600

export class ZooworkError extends Error {
  status: number
  /**
   * The machine-readable error code. Match on this, never on the message.
   *
   * TWO VOCABULARIES, because there are two error envelopes — staging-verified 2026-08-07. The
   * sessions/schedules/environments family answers `{ error: { type, message } }` with a bare code
   * (`agent_not_running`, `session_archived`, `environment_not_ready`); the agents family answers
   * `{ code, detail }` with a DOTTED one (`service_api.not_found`). Both land here, so a caller
   * always gets something — but do not assume one spelling covers both, and prefer `status` when
   * you only need the class of failure.
   *
   * A third, MAPPED envelope carries both: `{ code, detail, error: { type, message } }`, e.g. the
   * Vault Session errors (`code: "vault.binding_revoked"`, `error.type: "vault_binding_revoked"`).
   * `type` reads `error.type` first and falls back to the top-level `code`, so there it holds the
   * bare code; the dotted one is in {@link ZooworkError.code}. When the two differ, look in `code`
   * for the dotted code. A numeric code is kept as its string form.
   */
  type?: string
  /**
   * @beta The top-level `code` of the JSON error body, when it has a string one; read from the WHOLE
   * body, so it survives an envelope longer than {@link ZooworkError.bodySnippet}. Unlike `type`, it
   * never falls back to `error.type`: a mapped envelope (`{ code, detail, error: { type, message } }`)
   * carries the dotted code here (`vault.binding_revoked`) and Engine's bare one in `type`. Only a
   * non-empty string is kept here; a numeric code reaches `type` alone, as its string form.
   *
   * This is the ZooWork server's code, not a Node.js system error code (`ECONNRESET`, `ETIMEDOUT`),
   * and not `ZooworkWebhookError.code`, which names a signature failure.
   */
  code?: string
  /**
   * `Content-Type` of the error response. The field that tells an edge error page apart from an
   * API answer: both envelopes above are `application/json`, while a gateway 502/504 arrives as
   * `text/html` — the edge replaces the origin's body wholesale, so no JSON survives to parse
   * (verified 2026-08-30 against both deployments;
   * `notes/probes/system-message-cold-session-probe.mts`).
   */
  contentType?: string
  /** First {@link BODY_SNIPPET_LIMIT} characters of the raw error body, whatever it was.
   * Without it a non-JSON failure cannot be reconstructed from `status` alone. */
  bodySnippet?: string
  /**
   * Cloudflare ray id (`cf-ray` response header), when the response crossed Cloudflare. It
   * survives even the replaced-body case above — on an HTML 502 it is the only correlation id
   * left, and the value to quote when reporting a gateway failure.
   */
  cfRay?: string
  /** Correlation id from the error envelope (`request_id` on either vocabulary), when the
   * server includes one. Usually absent today. */
  requestId?: string
  /**
   * Transport-class transient hint: `true` for 408, 429, 502, 503 and 504. It says the failure
   * CLASS tends to pass, not that a replay is safe — retrying a `postEvents` without an
   * `idempotency_key` can still deliver twice. Pair it with idempotency keys before looping.
   */
  retryable: boolean
  constructor(
    status: number,
    message: string,
    type?: string,
    extra?: { contentType?: string; bodySnippet?: string; cfRay?: string; requestId?: string; retryable?: boolean; code?: string },
  ) {
    super(message)
    this.name = 'ZooworkError'
    this.status = status
    if (type) this.type = type
    if (extra?.code) this.code = extra.code
    if (extra?.contentType) this.contentType = extra.contentType
    if (extra?.bodySnippet) this.bodySnippet = extra.bodySnippet
    if (extra?.cfRay) this.cfRay = extra.cfRay
    if (extra?.requestId) this.requestId = extra.requestId
    this.retryable = extra?.retryable ?? RETRYABLE_STATUSES.has(status)
  }
}

/** The server code of a `createSession` carrying Vault fields where Vault is not available. */
const VAULT_SESSION_FIELDS_UNAVAILABLE = 'vault.session_fields_unavailable'

/** Whether `code` is the error's top-level `code` or its `type`: a mapped envelope may carry the
 * dotted code at the top level beside a different nested `error.type`. */
function hasCode(error: ZooworkError, code: string): boolean {
  return error.code === code || error.type === code
}

/**
 * @beta Vault is a beta feature that is not enabled for this account or environment, or the
 * credential cannot use it (Vault needs a Platform API key). Thrown by the Vault methods for
 * 404 `service_api.not_found`, and by `createSession` for 400 `vault.session_fields_unavailable`.
 *
 * It IS a {@link ZooworkError}: `status`, `type` (the server's code, verbatim), `bodySnippet` and
 * the other fields are those of the response; only the message adds the hint. Ask ZooWork to
 * enable Vault for your account, or point the client at an environment where it is enabled.
 */
export class VaultBetaUnavailableError extends ZooworkError {
  constructor(cause: ZooworkError) {
    super(...hinted(cause, VAULT_BETA_HINT))
    this.name = 'VaultBetaUnavailableError'
    this.cause = cause
  }
}

const VAULT_BETA_HINT =
  'Vault beta is not enabled for this account or environment, or this credential cannot use Vault; ' +
  'Vault needs a Platform API key'

/** The constructor arguments of a copy of `error` whose message ends with `(hint)`; every response field is kept. */
function hinted(error: ZooworkError, hint: string): ConstructorParameters<typeof ZooworkError> {
  return [
    error.status,
    `${error.message} (${hint})`,
    error.type,
    {
      contentType: error.contentType,
      bodySnippet: error.bodySnippet,
      cfRay: error.cfRay,
      requestId: error.requestId,
      retryable: error.retryable,
      code: error.code,
    },
  ]
}

/** A {@link ZooworkError} like `error`, with `hint` appended to the message and `error` as its `cause`. */
function withHint(error: ZooworkError, hint: string): ZooworkError {
  const copy = new ZooworkError(...hinted(error, hint))
  copy.cause = error
  return copy
}

/**
 * @beta `true` when a failure means the Vault beta is not available to this client: a
 * {@link VaultBetaUnavailableError}, or any {@link ZooworkError} whose top-level `code` or `type` is
 * `vault.session_fields_unavailable`. It does not cover `revokeSessionVaultBinding`, whose 404 can
 * also mean an unknown Agent or Session.
 */
export function isVaultBetaUnavailable(error: unknown): boolean {
  return (
    error instanceof VaultBetaUnavailableError ||
    (error instanceof ZooworkError && hasCode(error, VAULT_SESSION_FIELDS_UNAVAILABLE))
  )
}

/**
 * How a Vault call's failure reaches the caller. On the Vault routes the service answers exactly
 * what a missing path answers (404 `service_api.not_found`) while Vault is off; with Vault on, a
 * missing Vault, credential or ledger is `vault.not_found` instead, so the 404 is unambiguous.
 * The revoke route is the exception: an Agent or Session the key cannot see is the same 404, so
 * that error keeps its class and only gains the hint.
 */
function vaultFailure(error: unknown, route: 'management' | 'revoke'): unknown {
  if (!(error instanceof ZooworkError) || error.status !== 404 || !hasCode(error, 'service_api.not_found')) return error
  if (route === 'management') return new VaultBetaUnavailableError(error)
  return withHint(
    error,
    'the Agent or Session was not found for this key, or Vault beta is not enabled for this account or environment',
  )
}

/** A JSON code value kept verbatim as a string: a non-empty string as is, a number or boolean as
 * its string form; anything else (empty, object, array, null) is no code. */
function verbatimCode(value: unknown): string | undefined {
  if (typeof value === 'string') return value || undefined
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return undefined
}

/** The response facts worth keeping on every transport-level ZooworkError, whatever the body. */
function responseForensics(
  res: Response,
  text: string,
): { contentType?: string; bodySnippet?: string; cfRay?: string } {
  return {
    contentType: res.headers.get('content-type') ?? undefined,
    cfRay: res.headers.get('cf-ray') ?? undefined,
    bodySnippet: text ? text.slice(0, BODY_SNIPPET_LIMIT) : undefined,
  }
}

/**
 * Build the ZooworkError for a non-2xx response. Unpacks BOTH envelope vocabularies (see
 * {@link ZooworkError.type}); when neither matches — typically an edge error page whose body
 * replaced the origin's JSON — the message names status, content-type and ray id instead of a
 * bare `HTTP 502`. Those three are what turn an "HTTP 502, type: undefined" report into an
 * answerable one (2026-08-30). A structured `detail` object is deliberately NOT stringified
 * into the message (`[object Object]`); it stays readable in `bodySnippet`.
 */
function httpError(res: Response, text: string): ZooworkError {
  const forensics = responseForensics(res, text)
  let msg: string | undefined
  let type: string | undefined
  let requestId: string | undefined
  let code: string | undefined
  try {
    const j = JSON.parse(text) as {
      error?: { type?: unknown; message?: string; request_id?: string }
      message?: string
      code?: unknown
      detail?: unknown
      request_id?: string
    }
    // From the whole body, not `bodySnippet`: a long envelope is cut mid-JSON there.
    code = typeof j?.code === 'string' && j.code ? j.code : undefined
    const detail = typeof j?.detail === 'string' ? j.detail : undefined
    msg = j?.error?.message || j?.message || detail || undefined
    type = verbatimCode(j?.error?.type) ?? verbatimCode(j?.code)
    requestId = j?.error?.request_id ?? j?.request_id
  } catch {
    /* non-JSON error body — usually the edge speaking, not the API */
  }
  if (!msg) {
    msg =
      `HTTP ${res.status}` +
      (forensics.contentType ? ` (${forensics.contentType})` : '') +
      (forensics.cfRay ? ` [cf-ray ${forensics.cfRay}]` : '')
  }
  return new ZooworkError(res.status, msg, type, { ...forensics, requestId, code })
}

export interface Ownership {
  owner_uid: string
  org_id: string
  project_id?: string | null
  visibility?: 'private' | 'project'
}

/**
 * Thinking level, in ascending order of reasoning. A model resolves a level it does not list in
 * `ModelInfo.thinking.levels` to the nearest listed one (ties go up), so `off` on a model that
 * cannot stop thinking becomes its lowest level.
 */
export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high' | 'max'

/**
 * Thinking levels that take effect as named on this model, in ascending order. Any other
 * {@link ThinkingLevel} resolves to the nearest listed one. `default` is the level the
 * platform applies when no level is set.
 */
export type ModelThinking = {
  default: ThinkingLevel
  levels: ThinkingLevel[]
}

export interface ModelInfo {
  model: string
  display_name?: string
  family?: string
  api?: string
  expired_at?: string | null
  expired_fallback_to?: string | null
  retired_at?: string | null
  revision?: number
  lifecycle_status?: 'active' | 'scheduled' | 'draining' | 'retired' | string
  /** `false` means this catalog row cannot be selected for a new Agent or config. */
  selectable?: boolean
  retire_not_before?: string | null
  default_for?: string[]
  /** Older servers may omit this capability. */
  thinking?: ModelThinking
  [k: string]: unknown
}

/** Approval behavior for one MCP server or one of its tools. */
export type McpToolPermission = 'always_ask' | 'always_allow'

/** Opt-in runtime coordinates sent only while a tool is executing, never during catalog discovery. */
export interface McpContextConfig {
  /** Add the coordinates under `params._meta['ai.zooclaw/context']` on `tools/call`. */
  meta?: boolean
  /** Add the coordinates as `x-zooclaw-*` headers on the tool call's HTTP requests. */
  headers?: boolean
}

export interface McpToolPermissionOverride {
  permission: McpToolPermission
  /** True requires permission: 'always_ask' and a decision for each call, even with a persistent grant.
   * Only allow-once or deny is offered. False/omission retains permission policy behavior. */
  requireConfirmation?: boolean
}

/** @beta The `auth` of an MCP server whose credential comes from the Session's Vault binding. */
export interface McpVaultAuth {
  type: 'vault'
}

/**
 * One remote MCP server, declared as `resource.mcp[]` on create or update.
 *
 * Staging-verified 2026-08-07, end to end, for unauthenticated public servers: the tools appear
 * in the model's manifest as `mcp__<server>__<tool>` and really execute. Servers that take a
 * Vault credential (`auth`, beta) passed the two-user Vault acceptance on staging for 0.15.0.
 * Two traps:
 *
 *  - `name` must not contain an underscore. The tool-name grammar is `mcp__<server>__<tool>`,
 *    so an underscore in the server name makes the split ambiguous and the server is rejected.
 *  - `credential` is a dead end for API-key callers. The slug is accepted and stored on the
 *    agent, but the endpoint that would hold the secret it points at
 *    (`PUT /agents/{id}/credentials/{app}`) is 404 through the gateway BY DESIGN. For a server
 *    that needs a credential, declare `auth: { type: 'vault' }` instead and attach a Vault that
 *    holds it when creating each Session (Vault, beta): each end user's own Vault, or one Vault
 *    that every Session shares for a key your application owns. A server that declares both
 *    `auth` and `credential` is disabled.
 *
 * Remote HTTP only; no stdio. Catalog failures emit `agent.error` with
 * `kind: 'mcp_connection_failed'` or `'mcp_authentication_failed'`, a server name,
 * an errorMessage and an optional reason. Preserve unknown reason values.
 * Healthy catalogs remain tied to the configuration. Transient failed catalogs can expire:
 * a later catalog resolution may probe again, not a periodic retry or recovery guarantee.
 * These failure/recovery details are source-reviewed, not deployment-verified here.
 */
export interface McpServerDeclaration {
  type?: never
  server_id?: never
  /** Server slug. Appears in every tool name as `mcp__<name>__<tool>`. No underscores. */
  name: string
  /** Absolute URL of the MCP endpoint. Loopback, private ranges, cloud metadata and redirects are refused. */
  url: string
  /** Defaults to `streamable-http`. */
  transport?: 'streamable-http' | 'sse'
  /** Credential slug for a static bearer. Declarable, but unusable through the gateway — see above. */
  credential?: string
  /**
   * @beta Declare `{ type: 'vault' }` to have this server use the credential of the Session's Vault
   * binding. Engine uses Vault credentials only for servers that declare this. Such a server must
   * not also set `credential`, and `url` must be an HTTPS URL without embedded credentials, query
   * or fragment. A Session without a Vault binding never connects to it. Needs Vault enabled; see
   * the Vault notes in the README.
   */
  auth?: McpVaultAuth
  /** Expose only these tool names from this server. Omit for all of them. */
  toolFilter?: string[]
  /**
   * How tools reach the model. `deferred` (the default when omitted) keeps them behind
   * `tool_search` / `tool_describe` until loaded; `direct` declares them on the first request.
   * There is no `auto` value.
   */
  exposure?: 'deferred' | 'direct'
  /**
   * Opt in to runtime coordinates for this server. Both switches default to false. The context
   * can include agent/session/computer ids and, when available, run/turn/config/actor fields.
   * Catalog discovery never receives it. Header delivery may be unavailable through proxies;
   * `_meta` is the portable option.
   */
  context?: McpContextConfig
  /** Default approval behavior for every tool on this server. Omit for the existing default-allow behavior. */
  permission?: McpToolPermission
  /**
   * Per-tool approval overrides keyed by the server's original tool name, not its
   * `mcp__<server>__<tool>` name. Keys are exact and cannot contain `*`; at most 64 entries.
   */
  tools?: Record<string, McpToolPermissionOverride>
  [k: string]: unknown
}

/** One application-executed tool declared under {@link AgentResource.custom_tools}. */
export interface CustomToolDeclaration {
  /** Unique within the Agent; 1–64 ASCII letters, numbers, `_` or `-`. Reserved runtime names are rejected. */
  name: string
  /** Non-empty tool description, at most 4 KiB UTF-8. */
  description: string
  /** JSON Schema for the input. Its top-level `type` must be `object`; at most 16 KiB serialized. */
  input_schema: { type: 'object'; [k: string]: unknown }
  /** Result wait budget in milliseconds. Defaults to 600,000; maximum 86,400,000. */
  timeoutMs?: number
}

/**
 * The system-prompt pin (`resource.system_prompt`).
 *
 * Pin an immutable PLATFORM template version, or override the whole template with a CUSTOM one
 * (`base_version` records the platform version it derives from; the template must fill all 13
 * functional slots exactly once and stay under 64 KiB UTF-8). Create pins the platform version
 * active at that moment on its own — a plain create answered `{source:'platform',version:1}`,
 * staging-verified 2026-08-14 — and the pin NEVER follows a later activation on its own:
 * ordinary PUTs, skill changes and rerenders keep it. Moving it is an explicit call,
 * {@link ZooworkClient.upgradeSystemPrompt}.
 *
 * On PUT this section is REPLACE-ON-WRITE, like `tool_policy` — not merged.
 */
export type SystemPromptDeclaration =
  | { source: 'platform'; version: number }
  | { source: 'custom'; base_version: number; template: string }

/**
 * How an unattended cron fire is judged (`command`: a sandbox command whose exit 0 means
 * satisfied — ≤8 KiB, `timeoutSec` 1–600 (default 120); `rubric`: an LLM grader in a fresh
 * context — `rubric.type` must be `'text'`, ≤32 KiB). `subagent` is a reserved slot the API
 * still rejects. Validation is write-strict at EVERY level: an unknown key anywhere in the
 * outcome object is a 400 naming the field, so a typo cannot silently drop a limit.
 */
export type OutcomeEvaluator =
  | { type: 'command'; command: string; timeoutSec?: number; cwd?: string; skipIfUnchanged?: boolean }
  | { type: 'rubric'; rubric: { type: 'text'; text: string }; model?: string }

/**
 * What "done" looks like for an unattended cron fire — evaluated INSIDE the run.
 *
 * Attach it to a cron schedule (`payload.outcome`) or as an agent-level default (top-level
 * `outcome` on {@link AgentResource}); the job-level value overrides the default, and an
 * explicit `null` on the job disables the default for that job. It governs cron fires ONLY —
 * interactive sessions never evaluate, and neither did legacy heartbeats. The runtime loops
 * evaluate → revise → finalize inside the same run, up to `maxIterations` (1–5, default 3),
 * and under the default `publish: 'after_satisfied'` nothing that failed evaluation is
 * announced or published. `description` is what the evaluator judges against, ≤4096 chars.
 *
 * Staging-verified 2026-08-14: a schedule carrying this was accepted (201) and read back
 * verbatim under `payload.outcome`, and an agent-level PUT landed in `declared.outcome`.
 */
export interface OutcomeConfig {
  description: string
  evaluator: OutcomeEvaluator
  /** 1–5; the engine defaults an omitted value to 3 at run time (nothing is stored for you). */
  maxIterations?: number
  /** Defaults to `after_satisfied` at run time: an unsatisfied result stays unpublished. */
  publish?: 'after_satisfied' | 'always' | 'never'
}

/**
 * Partial `model` section for {@link ZooworkClient.updateAgent}. `model.thinking` merges on its
 * own, so `{ thinking: null }` alone clears the declared level; `primary` is not required.
 */
export type AgentModelUpdate = Partial<NonNullable<AgentResource['model']>>

/**
 * Opt-in typing for the `sections` argument of `updateAgent`. `updateAgent` itself still takes
 * `Record<string, unknown>` so existing callers compile unchanged; write
 * `const update = { model: { thinking: null } } satisfies AgentUpdate` (or annotate with this
 * type) to have the compiler check `model` and reject an unknown thinking level.
 */
export type AgentUpdate = { model?: AgentModelUpdate; [section: string]: unknown }

export interface AgentResource {
  name: string
  /** Named IANA timezone used in prompt context and message timestamps, e.g. `Asia/Shanghai`. */
  userTimezone?: string
  /**
   * Omit this section to pin the platform's current model defaults at create time. Those
   * defaults can rotate; call `listModels()` and set `primary` explicitly for deterministic
   * provisioning. `max_tokens` caps output tokens per model request; omit only that field to
   * use the platform token limit.
   *
   * `thinking` is the Agent's default thinking level. Omit it to use the platform default for
   * the model; send `null` in an update (PUT) to clear a previously declared value. Check
   * `ModelInfo.thinking.levels` from `listModels()` for the levels a model accepts.
   */
  model?: { primary: string; input?: string[]; max_tokens?: number; thinking?: ThinkingLevel | null }
  persona?: { docs: { name: string; content: string; seed_policy?: string }[] }
  /**
   * Skills attached at creation. Each entry needs `skill_id` (a `name`-only entry is rejected
   * with 400) and stays on the version resolved at creation, including `'latest'`; assign a Skill
   * later with no `versionPin` to keep it on the newest version. `[]` turns off automatic global
   * Skills. An entry with `name` makes the list the Agent's exact Skill set: global Skills are not
   * attached even with `include_global_skills: true`, and later assignment calls return
   * `409 source_owned_skills`.
   */
  skills?: { skill_id: string; name?: string; version?: number | 'latest' }[]
  /**
   * Defaults to true. False disables automatic global Skills without removing explicitly
   * listed Skills. An explicit empty `skills` array also opts out.
   */
  include_global_skills?: boolean
  labels?: Record<string, string>
  /**
   * Tool-surface and approval policy. Name selectors in `allow`, `deny`, `rules[].match.tool`,
   * `afterRules[].match.tool`, and MCP names in `deferred.pinned` accept an exact name, `*`, or
   * one trailing `prefix*`. Other wildcard forms match nothing. `alsoAllow` and
   * `permissions` keys remain exact. Kept open for forward-compatible policy fields.
   */
  tool_policy?: Record<string, unknown>
  /**
   * Remote MCP servers. A server that needs a credential gets it from a Vault (beta): declare
   * `auth: { type: 'vault' }` and create each Session with `vault_ids`. See
   * {@link McpServerDeclaration}. Use {@link RegisteredMcpReference} for a registered project server.
   */
  mcp?: (McpServerDeclaration | RegisteredMcpReference)[]
  /**
   * Tools executed by your application. At most 32. A model call emits
   * `agent.custom_tool_use`; return the result with `resolveCustomToolCall` or a
   * `user.custom_tool_result` event. Source-reviewed; deployment availability is unverified.
   */
  custom_tools?: CustomToolDeclaration[]
  /**
   * System-prompt pin. Omitted on create means "the platform version active right now", pinned
   * from then on. REPLACE-ON-WRITE on PUT, like `tool_policy` — see {@link SystemPromptDeclaration}.
   */
  system_prompt?: SystemPromptDeclaration
  /**
   * Agent-level default outcome for unattended cron fires. A schedule's `payload.outcome`
   * overrides it per job; an explicit `null` there opts that job out. See {@link OutcomeConfig}.
   */
  outcome?: OutcomeConfig | null
  sandbox?: { scope: 'agent' | 'session' }
  environment_id?: string
  environment_version?: number
  /** Background Memory consolidation. See {@link AgentMemoryConfig}. */
  memory?: AgentMemoryConfig
}

/**
 * Agent Memory settings. `dreaming.enabled` (default `true`) lets the runtime consolidate the
 * Agent's Memory between turns: it merges duplicates, replaces corrected facts and saves facts a
 * finished conversation left unsaved, which changes Memory IDs and versions. Send
 * `{ dreaming: { enabled: false } }` to turn it off. `memory` accepts only `dreaming`; another
 * key is `400 invalid_request`.
 */
export interface AgentMemoryConfig {
  dreaming?: { enabled: boolean }
}

/**
 * Agent lifecycle state. Two fields, two very different meanings:
 *
 *  - `desired_state` is the one that gates the API. `running` is the precondition for
 *    createSession/postEvents; anything else is `409 agent_not_running`.
 *  - `actual_state` is derived from the desired state and the active config, not observed
 *    readiness. An enabled Agent with a rendered config reports `active`; a stopped one
 *    reports `stopped`, and one being deleted reports `deleting`. Channel health is not part
 *    of it, so an API-only Agent does not wait in `activating`, and it is not an
 *    execution-readiness probe either. Gate on `desired_state`, and never poll this field
 *    for `running` — that is not one of its values.
 *
 * Source-reviewed against Engine; deployment availability is unverified.
 */
export interface AgentStatus {
  /**
   * The effective state: the Computer's state when the Computer is not `running`, otherwise
   * the Agent's own switch ({@link AgentStatus.agent_desired_state}).
   */
  desired_state?: 'running' | 'stopped' | 'deleted' | string
  /** The Agent's own start/stop switch. Absent on deployments that do not report it. */
  agent_desired_state?: 'running' | 'stopped' | 'deleted' | string
  /** The state of the Computer the Agent runs on. Absent on deployments that do not report it. */
  computer_desired_state?: 'running' | 'stopped' | 'deleted' | string
  actual_state?: 'activating' | 'active' | 'degraded' | 'error' | 'stopped' | 'deleting' | string
  /** Authoritative config version on the READ path (GET/PUT). */
  config_version?: number
  render_state?: string
  status_message?: string | null
  /**
   * Legacy placeholders kept for compatibility, not observed channel counts: `expected` and
   * `connected` are `0` and `degraded_since` is `null`. Use {@link ZooworkClient.listChannels}
   * for an Agent's channel bindings.
   */
  channels?: { expected?: number; connected?: number; degraded_since?: string | null }
  [k: string]: unknown
}

export interface AgentSkill {
  skill_id?: string
  name?: string
  version?: number | string
  scope?: 'global' | 'org' | 'personal' | 'pack' | string
  eligible?: boolean
  files?: { path: string; size?: number; sha256?: string }[]
  [k: string]: unknown
}

/** Source-reviewed asynchronous capability-configuration state for one channel feature. */
export interface AgentChannelCapabilitySync {
  state: 'pending' | 'applied' | 'retry' | 'error'
  [k: string]: unknown
}

export interface FeishuChannelProviderStatus {
  state: 'ready' | 'degraded'
  missing_scopes: string[]
  approval_state?: 'pending_admin' | null
  [k: string]: unknown
}

export interface FeishuDocumentsCapability {
  permission_admin_enabled: boolean
  sync: AgentChannelCapabilitySync
  provider: FeishuChannelProviderStatus
  [k: string]: unknown
}

export interface AgentChannelCapabilities {
  feishu_documents?: FeishuDocumentsCapability | null
  [k: string]: unknown
}

/**
 * One platform account bound to an agent, as the channel service reports it.
 * `dm_policy` / `group_policy` are the reachability policies (`'open'` is the
 * server default); `health`/`status`/`status_code` are the connection's state
 * as the platform adapter sees it.
 */
export interface AgentChannel {
  /** Stable ID of the connection. */
  channel_id?: string
  platform: string
  account: string
  display_name?: string | null
  dm_policy?: string
  group_policy?: string
  enabled?: boolean
  health?: string
  status?: string
  status_code?: string | null
  /** Source-reviewed capability state. Omitted when the platform reports none. */
  capabilities?: AgentChannelCapabilities | null
  /** Saved interaction settings. Omitted when the channel service reports none. */
  interaction_settings?: ChannelInteractionSettings | null
  [k: string]: unknown
}

/**
 * The chat platforms you can bind. Feishu, Slack, WeCom and WeChat were staging-verified
 * 2026-08-28. Direct DingTalk support is source-reviewed, not deployment-verified here.
 *
 * Three of them have a server-driven QR flow ({@link GuidedSetupPlatform}); Slack does not,
 * and structurally cannot — a Slack app is created by a person and its tokens only ever exist
 * in that person's browser, so {@link AddChannelInput} with `botToken` + `appToken` is its
 * permanent path.
 *
 * WeChat is the one platform that goes the other way: `'weixin'`/`'wechat'` on
 * {@link ZooworkClient.addChannel} answers `400 channel.weixin_setup_required`, so the QR flow
 * is its ONLY path. DingTalk uses `'dingtalk-connector'` and currently has a direct config path
 * only on the public API; its product QR flow is not exposed here. See {@link AddChannelPlatform}.
 */
export type ChannelPlatform = 'feishu' | 'slack' | 'wecom' | 'weixin' | 'dingtalk-connector'

/**
 * The platforms {@link ZooworkClient.addChannel} accepts — every {@link ChannelPlatform}
 * except WeChat, which refuses explicit config and takes the QR flow only.
 */
export type AddChannelPlatform = 'feishu' | 'slack' | 'wecom' | 'dingtalk-connector'

/**
 * The platforms with a server-driven QR flow: {@link ZooworkClient.startChannelSetup} →
 * render the URI → poll. Slack is absent by design, not by omission.
 *
 * The three differ in what the setup answer carries and in what the body may say
 * (staging-verified 2026-08-28):
 *
 * - `feishu` — answers `verification_uri_complete` and a `poll_interval`; takes `brand`,
 *   `account`, `dm_policy`, `group_policy`; `expires_in: 600`.
 * - `wecom` — answers `qrcode_url` and NO `poll_interval` (you pick the cadence); takes
 *   `account`, `dm_policy`, `group_policy`; `expires_in: 300`.
 * - `weixin` — answers `qrcode_url`, which may be a URL *or* an inline `data:image/…` payload;
 *   takes `dm_policy` only, `'open'` or `'disabled'` (the account is pinned to `'default'` and
 *   the group policy to `'disabled'` server-side); `expires_in: 300`.
 */
export type GuidedSetupPlatform = 'feishu' | 'wecom' | 'weixin'

/**
 * Who may reach the Agent through a channel, and when it answers in groups. Omit a field to keep the
 * current setting; `null` is `400 service_api.invalid_body`. Lists hold platform sender or group IDs,
 * at most 500; with an `'allowlist'` policy they must be explicit IDs, so `'*'` is rejected.
 *
 * Platforms support different settings: read `interaction_settings.supports_group_allowlist`,
 * `supports_mention` and `supports_topic_followup` first. An unsupported setting is
 * `400 channel.unsupported_setting` (staging, 2026-11-17: Slack has no group allowlist, WeCom no
 * `require_mention`).
 */
export interface ChannelInteractionInput {
  /** Sender IDs allowed to send direct messages when `dm_policy` is `'allowlist'`. */
  allow_from?: string[]
  /** Group IDs the Agent answers in when `group_policy` is `'allowlist'`. */
  group_allow_from?: string[]
  /** Whether a group message needs an @mention of the Agent. */
  require_mention?: boolean
  /**
   * Feishu only. `'auto'` answers follow-ups in a topic the Agent already joined without a new
   * @mention; `'require_mention'` needs one. On creation it also gives each group topic its own
   * Session. Supported when `interaction_settings.supports_topic_followup` is true.
   */
  topic_followup?: 'auto' | 'require_mention'
}

/** The saved interaction settings a channel reports in `interaction_settings`. */
export interface ChannelInteractionSettings {
  /** Pass as `expected_config_version` on {@link ZooworkClient.updateChannel}. */
  config_version: number
  allow_from: string[]
  group_allow_from: string[]
  require_mention?: boolean | null
  topic_followup?: 'auto' | 'require_mention'
  supports_group_allowlist?: boolean
  supports_mention?: boolean
  supports_topic_followup: boolean
  dm_policies?: ('open' | 'allowlist' | 'disabled')[]
  group_policies?: ('open' | 'allowlist' | 'disabled')[]
  /** `'pending'` until the platform adapter applies the saved settings. */
  apply_state: 'pending' | 'applied' | 'paused'
  [k: string]: unknown
}

export interface AddChannelInput extends ChannelInteractionInput {
  /**
   * See {@link AddChannelPlatform}. Typed loosely so a newly supported platform needs no SDK
   * release. `'weixin'`/`'wechat'` is refused here with `400 channel.weixin_setup_required` —
   * use {@link ZooworkClient.startChannelSetup} instead.
   */
  platform: AddChannelPlatform | (string & {})
  /**
   * The connection's account name. Omit it or pass `'default'`: each Agent has one connection per
   * platform, and with a Platform API key any other name answers `400 channel.account_invalid`.
   * Responses report the connection as `'default'`, and {@link ZooworkClient.updateChannel} /
   * {@link ZooworkClient.removeChannel} address it by `platform` alone (staging-verified
   * 2026-11-05).
   */
  account?: string
  display_name?: string
  /**
   * Server default: `'open'`. DingTalk accepts `'open'` or `'allowlist'` with explicit
   * {@link AddChannelInput.allow_from} IDs; `'pairing'` is rejected everywhere.
   */
  dm_policy?: string
  /** Server default: `'open'`. */
  group_policy?: string
  /**
   * Platform credentials for the direct (non-QR) path. Keys are platform-specific and
   * **camelCase**; anything else is stored and ignored:
   *
   * - `slack` — `{ botToken: 'xoxb-…', appToken: 'xapp-…' }`, both required (socket mode
   *   needs the app-level token as well as the bot token)
   * - `wecom` — `{ botId, secret }`, both required
   * - `feishu` — `{ appId, appSecret, domain }`, only when skipping the QR flow
   * - `dingtalk-connector` — `{ clientId, clientSecret }`; no public guided QR route
   *
   * A new Feishu channel replies inside the originating topic by default; pass
   * `{ replyInThread: 'disabled' }` here to reply in the main chat instead.
   */
  config?: Record<string, unknown>
  /** Feishu only. Enable document-permission administration; defaults to false. */
  permission_admin_enabled?: boolean
}

export interface UpdateChannelInput extends ChannelInteractionInput {
  /** Which binding to touch — see {@link AddChannelInput.account}. Server default: `'default'`. */
  account?: string
  dm_policy?: string
  group_policy?: string
  enabled?: boolean
  /** Feishu only. Other platforms reject this field when it is present. */
  permission_admin_enabled?: boolean
  /** `interaction_settings.config_version` you last read; a stale one rejects the write. */
  expected_config_version?: number
}

/**
 * Body for {@link ZooworkClient.startChannelSetup}. Every field is optional, and each platform
 * reads a different subset — see {@link GuidedSetupPlatform}. A field a platform does not read
 * is ignored rather than rejected: `weixin` accepts an `account` in the body and still binds
 * `'default'` (staging-verified 2026-08-28).
 */
export interface ChannelSetupInput extends ChannelInteractionInput {
  /** Feishu only: `'feishu'` (default) or `'lark'` — the international brand of the same platform. */
  brand?: 'feishu' | 'lark'
  /**
   * The connection's account name. Omit it or pass `'default'`: each Agent has one connection per
   * platform, and with a Platform API key any other name answers `400 channel.account_invalid`.
   * Responses report the connection as `'default'`, and {@link ZooworkClient.updateChannel} /
   * {@link ZooworkClient.removeChannel} address it by `platform` alone (staging-verified
   * 2026-11-05).
   */
  account?: string
  /**
   * Server default: `'open'`. WeChat takes only `'open'` or `'disabled'` — `'allowlist'` is
   * `400 channel.allowlist_unsupported` there, and `'pairing'` is
   * `400 channel.pairing_unsupported` on every platform.
   */
  dm_policy?: string
  /** Server default: `'open'`. Ignored by WeChat, which forces `'disabled'`. */
  group_policy?: string
  /** Feishu only. Enable document-permission administration; defaults to false. */
  permission_admin_enabled?: boolean
}

/** @deprecated Use {@link ChannelSetupInput}; this is the same shape under the old name. */
export type FeishuSetupInput = ChannelSetupInput

/**
 * A running QR registration. Show the person doing the binding whichever URI the platform
 * answered — `verification_uri_complete` for Feishu, `qrcode_url` for WeCom and WeChat, so
 * `session.verification_uri_complete ?? session.qrcode_url` is the value to render — then poll
 * with {@link ZooworkClient.pollChannelSetup} / {@link ZooworkClient.waitForChannelSetup} until
 * it leaves `pending`. The session expires after `expires_in` seconds.
 *
 * Two of the three are QR-only: WeCom's `qrcode_url` is a URL you encode yourself, and WeChat's
 * may be a URL *or* an inline `data:image/…` payload you render directly, so check the prefix
 * before you feed it to a QR encoder.
 */
export interface ChannelSetupSession {
  session_id: string
  /** Feishu only — the URI to encode into a QR code. */
  verification_uri_complete?: string
  /** WeCom and WeChat — a URL to encode, or (WeChat) an inline `data:image/…` image. */
  qrcode_url?: string
  expires_in: number
  /** Suggested seconds between polls. Feishu sends it; WeCom and WeChat never do. */
  poll_interval?: number | null
  [k: string]: unknown
}

/**
 * A running Feishu QR registration — {@link ChannelSetupSession} narrowed to the one platform
 * that always answers `verification_uri_complete`.
 */
export interface FeishuSetupSession extends ChannelSetupSession {
  verification_uri_complete: string
}

/**
 * One poll of a setup session. The gateway's own vocabulary for `status` is
 * `pending | success | expired | denied | error` (`denied` is Feishu-only); treat anything
 * unknown as still-in-flight rather than throwing.
 */
export interface ChannelPollResult {
  status: string
  channel_configured?: boolean
  message?: string | null
  poll_interval?: number | null
  [k: string]: unknown
}

/** @deprecated Use {@link ChannelPollResult}; this is the same shape under the old name. */
export type FeishuPollResult = ChannelPollResult

export interface AgentRecord {
  agent_id: string
  computer_id?: string
  /**
   * CREATE ONLY. `POST /agents` answers with a flat create receipt carrying this
   * field; `GET`/`PUT` answer with the projection instead, where the version lives at
   * `status.config_version`. Read it as `agent.status?.config_version ?? agent.config_version`.
   */
  config_version?: number
  /** The agent's configuration (name/model/persona/labels/mcp/...). Absent from the create receipt. */
  declared?: Record<string, unknown>
  registered_mcp_status?: Record<string, 'active' | 'inactive'>
  resolved_skills?: { skill_id: string; name?: string; version?: number | string; eligible?: boolean }[]
  /**
   * The Environment version this agent is actually pinned to. Audit-grade, but the
   * `environment_id` in here is NOT queryable: `getEnvironment()` on the platform default
   * answers 404, because the gateway forces an org selector and the default belongs to no org.
   * That is a selector mismatch, not a permission problem.
   */
  resolved_environment?: {
    environment_id?: string
    version?: number
    provider?: string
    template_ref?: string
    build_id?: string
    /** Defaults to `{ type: 'unrestricted' }` when the Environment declares no networking. */
    networking?: { type?: 'unrestricted' | 'limited' | string; allowed_hosts?: string[] }
    [k: string]: unknown
  }
  /**
   * `true` once the first sandbox has been created — from then on the Environment pin is
   * FROZEN and every attempt to change it is `409 environment_locked`. Stopping the agent does
   * not clear it, and there is no escape hatch through the gateway
   * (`POST /agents/{id}:replace-environment` is 404 there). Choose the Environment at create
   * time or live with it. Staging-verified 2026-08-07.
   */
  environment_locked?: boolean
  /** ISO 8601 instant the lock was written; `null` while still unlocked. */
  environment_locked_at?: string | null
  status?: AgentStatus
  ownership?: Ownership
  sandbox_resource_class?: string
  /** The Memory settings in force, with defaults applied. Absent from the create receipt. */
  memory?: { dreaming: { enabled: boolean } }
  [k: string]: unknown
}

/**
 * A skill registry row, as returned by `uploadSkill` / `listSkills`.
 *
 * `latest_version` came back as the STRING `"1"` from the multipart create on staging
 * (2026-08-07) while other surfaces spell it as a number — compare loosely, or `Number()` it.
 */
export interface SkillRecord {
  skill_id: string
  scope?: 'project' | 'org' | 'personal' | 'global' | 'pack' | string
  name?: string
  description?: string
  latest_version?: number | string | null
  /** `active`, … */
  status?: string
  pack_id?: string | null
  created_by?: string
  created_at?: string
  updated_at?: string
  /**
   * The tenant the gateway rewrote your upload to. `owner_uid` comes back `null` on an
   * `org`-scope skill — it belongs to the org, not to a person — so this is deliberately looser
   * than {@link Ownership}, which requires both.
   */
  ownership?: { owner_uid?: string | null; org_id?: string | null; project_id?: string | null; [k: string]: unknown }
  [k: string]: unknown
}

/**
 * The version row returned by uploadSkillVersion, not a SkillRecord.
 * Source-reviewed fields; no new live recording is implied. The response stays unmodified.
 */
export interface SkillVersionRecord {
  skill_id: string
  version: string | number
  state: 'pending' | 'ready' | 'failed' | string
  [k: string]: unknown
}

/**
 * One `session_transcripts` row, as projected by `getSession(…, { history: true })`.
 *
 * This is the AT-REST transcript, not the event log: conversation text lives under
 * `entry.message` (`{ role, content }`) for `entry_type: 'message'`. Use it to recover an
 * answer whose events you missed; use `listEvents` when you want the event stream.
 */
export interface SessionHistoryEntry {
  seq: number
  entry_type: string
  entry: Record<string, unknown>
  created_at?: string
}

/**
 * The Session's queue-mode selection, present on `getSession` reads. This SDK has no method
 * that changes it. Source-reviewed against Engine; deployment availability is unverified.
 */
export interface SessionQueue {
  /** The mode chosen for this Session, or `null` when it follows `default_mode`. */
  selected_mode: 'steer' | 'followup' | 'collect' | 'interrupt' | string | null
  /** The mode of the config version the Session runs on (`steer` when the config sets none). */
  default_mode: 'steer' | 'followup' | 'collect' | 'interrupt' | string
  /** `selected_mode` when set, otherwise `default_mode`. */
  effective_mode: 'steer' | 'followup' | 'collect' | 'interrupt' | string
  /** Increments each time the selected mode changes. */
  selection_version: number
  /** Whether the Session accepts a queue-mode change; archived and read-only Sessions do not. */
  writable: boolean
  /** Why `writable` is false; `null` when it is true. */
  unavailable_reason: 'session_archived' | 'vault_profile_restricted' | 'session_read_only' | string | null
  /** When a change takes effect: `next_turn_config_load`. */
  effective_boundary: 'next_turn_config_load' | string
  [k: string]: unknown
}

/** One model a Session can be switched to; see {@link SessionModel.available_models}. */
export interface SessionModelOption {
  /** Pass as {@link SessionModelUpdate} `model_id`. Spelled without the `litellm/` prefix. */
  id: string
  display_name: string
  /** Same meaning as `ModelInfo.thinking`. */
  thinking: ModelThinking
  [k: string]: unknown
}

/**
 * The model and thinking level of one Session, separate from the Agent's `model` configuration.
 * Returned by `getSessionModel` and `updateSessionModel`. Verified on staging on 2026-11-26,
 * except the effect on a turn and Vault, subscription and `auto`-routing Agents.
 */
export interface SessionModel {
  session_id: string
  /** `override` when this Session has its own model, `agent_default` when it follows the Agent. */
  mode: 'agent_default' | 'override' | string
  /**
   * The Session's own model in the catalog's full spelling (`litellm/…`, unlike
   * {@link SessionModelOption.id}), or `null` when it follows the Agent. There is no runtime
   * fallback: if the model cannot run, turns fail before any LLM call until another one is
   * selected. A planned retirement instead moves the Session to the replacement model, clearing
   * its level and advancing `selection_version`.
   */
  selected_model_id: string | null
  /** The Agent's model, as configured on the Agent. */
  default_model_id: string
  /** `auto` when the Agent routes each turn to a model itself. */
  default_mode: 'fixed' | 'auto' | string
  /** The model the next turn uses; `null` when it is not fixed (Agent `auto`) or `available` is false. */
  next_turn_model_id: string | null
  /** Display names, `null` when the model is not a listed platform model. */
  current_model_name: string | null
  default_model_name: string | null
  /** The thinking levels of the Session's current model (the Agent's one when it has no override). */
  current_model_thinking: ModelThinking | null
  /** Models an update can switch to. Empty while the Session is not writable. */
  available_models: SessionModelOption[]
  /** The Session's own thinking level, or `null` when it has none. */
  thinking: ThinkingLevel | null
  /**
   * The inherited Agent level, or `null` when none applies. `null` while the model is one fixed
   * with `updateSessionModel` (or the product UI), and when following an `auto` Agent with no
   * selected model. A model the Agent switched to itself during a turn (`mode: 'override'` from
   * an internal tool) still inherits the Agent level.
   */
  default_thinking: ThinkingLevel | null
  /** Absent on servers too old to accept `thinking` here. */
  thinking_supported?: boolean
  /** Send back as `expected_selection_version`; increments on every change to the selection. */
  selection_version: number
  /** Send back as `expected_config_version`. The Agent's config version. */
  config_version: number
  applies_from: 'next_turn' | string
  /** `true` when the Session is writable and its current model can run; always `false` when not writable. */
  available: boolean
  /** Whether `updateSessionModel` is accepted. */
  writable: boolean
  /**
   * Why the Session is not writable, or `task_model_unavailable` when it is writable but the
   * current model cannot run; `null` otherwise. The server checks archive, read-only, Vault,
   * then subscription restrictions in that order. `task_model_read_only` covers subagent Sessions,
   * Sessions whose `runtime_mode` is not `active`, and Sessions pinned to a config version
   * (`createSession` with an explicit `runtime_mode: 'active'` pins one).
   */
  unavailable_reason:
    | 'session_archived'
    | 'task_model_read_only'
    | 'vault_profile_restricted'
    | 'task_model_subscription_bound'
    | 'task_model_unavailable'
    | string
    | null
  [k: string]: unknown
}

type SessionModelVersions = {
  expected_selection_version: number
  expected_config_version: number
}

/** Select a model for one Session, optionally with a thinking level (`null` uses the model default). */
export type SessionModelSelect = SessionModelVersions & {
  model_id: string
  thinking?: ThinkingLevel | null
}

/**
 * Set or clear (`null`) only the Session's thinking level; a level also fixes the current model.
 * While following an `auto` Agent with no selected model a level alone is 400: use
 * {@link SessionModelSelect}.
 */
export type SessionThinkingUpdate = SessionModelVersions & {
  model_id?: undefined
  thinking: ThinkingLevel | null
}

/** Follow the Agent's model and thinking level again. */
export type SessionModelReset = SessionModelVersions & {
  model_id: null
  thinking?: null
}

/**
 * A change to a Session's model, its thinking level, or both. An omitted field and `null` mean
 * different things:
 *
 * - `model_id`: a string selects that model (with or without the `litellm/` prefix); `null`
 *   restores the Agent's model AND thinking level, so it cannot be combined with a level;
 *   omitted keeps the model.
 * - `thinking`: a level sets it and also fixes the current model for this Session (except while
 *   following an `auto` Agent with no selected model, which needs a `model_id`); `null` clears
 *   the Session's level. Omitting `thinking` keeps the Session's own level unless the model
 *   switches. A switch clears it, including fixing the current model under `auto` routing.
 *
 * Once a model is fixed with this call, the Session no longer inherits the Agent's level: without
 * one of its own it uses the model's default. Clearing the level of a Session that follows the Agent is a no-op.
 *
 * Supply at least one of `model_id` and `thinking`. Omitting both or pairing `model_id: null`
 * with a non-null level raises 400 `invalid_request` during body validation. Both expected
 * versions come from the last {@link SessionModel} you read.
 */
export type SessionModelUpdate = SessionModelSelect | SessionThinkingUpdate | SessionModelReset

export interface SessionRecord {
  session_id: string
  /** `api:{session_id}` for a session you created; `agent:{agent_id}:cron:{schedule_id}:…` for a scheduled fire. */
  session_key?: string
  /** `api` for sessions you create, `cron` for ones a schedule fired. */
  channel?: string
  /**
   * `getSession` and `listSessions` carry the latest run state (`running`, `succeeded`, …) here.
   * The `createSession` receipt does not include this field.
   */
  run_status?: string | null
  /** Pending approval count on getSession; not included in every session projection. */
  pending_approvals?: number
  /** Pending application-executed custom-tool count on getSession. */
  pending_custom_tool_calls?: number
  pending_approval_ids?: string[]
  pending_approval_ids_complete?: boolean
  pending_custom_tool_call_ids?: string[]
  pending_custom_tool_call_ids_complete?: boolean
  /**
   * `running` on a `createSession` receipt, nullable on `getSession`, and absent from
   * `listSessions` rows. This is not the run outcome; read {@link SessionRecord.run_status}
   * from a later read instead.
   */
  status?: string | null
  metadata?: Record<string, unknown>
  archived?: boolean
  /** Present on filtered pages only when `includeDeleted` was requested. */
  deleted?: boolean
  idle_compaction?: boolean | null
  pinned_config_version?: number | null
  runtime_mode?: 'active' | 'preview' | 'authoring' | 'evaluation' | string
  config_version?: number
  /**
   * The config version this Session takes its Skills from, when one was recorded at creation.
   * Absent otherwise.
   */
  skill_config_version?: number
  /**
   * Isolation mode, recorded when the Session is created and never changed. `shared` means the
   * Session uses the Agent's one `/workspace`, Agent Memory and Artifacts. A Session created
   * without `isolation` records `shared`; a Session created with Vault credentials records the
   * `isolation` it asked for. Absent on Sessions created before the mode was recorded.
   */
  isolation?: 'shared' | 'session' | string
  /** @beta Present on a `createSession` receipt with Vault fields: the Agent's project, `null` for the Default Project. */
  project_id?: string | null
  /** @beta Present on a `createSession` receipt with Vault fields. */
  vault_ids?: string[]
  /**
   * @beta Present on a `createSession` receipt with Vault fields. Store `vault_binding.revision` with
   * the Session: `revokeSessionVaultBinding` and `createVaultOffboarding` send it back.
   */
  vault_binding?: VaultBinding
  /** Queue-mode state; present on `getSession`, not on list rows or the `createSession` receipt. */
  queue?: SessionQueue
  updated_at?: string
  /** Activity sort key used by filtered cursor listing. */
  last_activity_at?: string
  /** Opaque per-row resume cursor returned only by {@link ZooworkClient.listSessionPage}. */
  list_cursor?: string
  /** Present only when the read asked for `history: true`; the most recent `limit` rows, in order. */
  history?: SessionHistoryEntry[]
  [k: string]: unknown
}

/** Write-side events, including `user.custom_tool_result`; unsupported types are rejected by the API. */
export interface OutboundEvent {
  type: string
  content?: unknown
  /**
   * user.message on an API session only, including createSession.initial_events.
   * ref is 1–200 ASCII characters from [A-Za-z0-9._:@+-]. Omit actor to use the owner.
   * Map an authenticated application user to a stable opaque ref on YOUR server.
   * This selects memory attribution, not authentication, session authorization or file isolation.
   * IM sessions reject actor; token and other actor keys are rejected with HTTP 400.
   * Source-reviewed; deployment availability must be verified separately.
   */
  actor?: { ref: string; token?: never }
  [k: string]: unknown
}

export type CustomToolResultImageMimeType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

/** One content block returned by an application-executed custom tool. */
export type CustomToolResultContent =
  | { type: 'text'; text: string }
  | { type: 'json'; value: unknown }
  | {
      type: 'image'
      source: { type: 'base64'; media_type: CustomToolResultImageMimeType; data: string }
    }
  | { type: 'image'; data: string; mime_type: CustomToolResultImageMimeType }

/** Write-side result event for {@link ZooworkClient.postEvents}. */
export type CustomToolResultEvent = OutboundEvent & {
  type: 'user.custom_tool_result'
  content: CustomToolResultContent[]
  is_error?: boolean
  /** When true, stops further LLM turns once all tool calls in the current batch finish, timeout, or cancel. */
  end_turn?: boolean
  idempotency_key?: string
} & (
    | { /** The `callId` from `agent.custom_tool_use`. */ custom_tool_use_id: string; call_id?: never }
    | { /** Accepted alias for `custom_tool_use_id`. */ call_id: string; custom_tool_use_id?: never }
  )

/** Options for the filtered cursor lane. Filters are part of the cursor scope. */
export interface SessionListPageOptions {
  /** Opaque cursor returned by this same filter scope. Omit to start at `sls1:0`. */
  cursor?: string
  /** 1–100; server default 50. */
  limit?: number
  excludeChannels?: string[]
  includeSurfaces?: string[]
  runtimeModes?: Array<'active' | 'preview' | 'authoring' | 'evaluation'>
  includeArchived?: boolean
  /** Include deleted Session tombstones for history reconciliation. Changes the cursor scope. */
  includeDeleted?: boolean
}

/** One filtered session page. `next_cursor` is null at the end. */
export interface SessionListPage {
  sessions: SessionRecord[]
  next_cursor: string | null
  /** Present and true only when deleted tombstones were requested. */
  includes_deleted?: true
}

/** One `postEvents` receipt. An accepted event carries the full event object's fields too. */
export interface PostEventReceipt {
  id?: string | null
  type?: string
  accepted?: boolean
  [k: string]: unknown
}

/** One page of the unified event history, with its pagination fields when the server sends them. */
export interface SessionEventPage {
  events: SessionEvent[]
  hasMore?: boolean
  nextCursor?: string | null
}

/**
 * Where an event read starts: omit `cursor` for the beginning of the unified history, or pass a
 * saved one to continue after it. `after` is not accepted here; it selects a separate,
 * deprecated overload, so an editor flags any call that uses it.
 */
export interface EventCursorPosition {
  /** Opaque resume token: a page's `nextCursor`, or a streamed event's `cursor`. Do not build one from `seq`. */
  cursor?: string
  after?: undefined
}

/**
 * @deprecated Engine-only lane position. Use {@link EventCursorPosition}.
 *
 * That lane numbers events differently from the unified history and omits your own inputs
 * (`user.message`, …), so `after: event.seq` with a `seq` from the unified history silently
 * skips events and returns them renumbered. Keep it only for numeric positions stored from that
 * lane before cursors existed. The server rejects `after` and `cursor` together.
 */
export interface LegacyEventPosition {
  /** @deprecated Engine-only lane sequence, not a unified `SessionEvent.seq`. Use `cursor`. */
  after?: number
  cursor?: undefined
}

type AnyEventPosition = EventCursorPosition | LegacyEventPosition

/** Filters for {@link ZooworkClient.listEvents} and {@link ZooworkClient.listEventsPage}. */
export interface ListEventsOptions {
  types?: string[]
  limit?: number
}

/** Filters for {@link ZooworkClient.listAllEvents}. */
export interface ListAllEventsOptions {
  types?: string[]
  pageSize?: number
}

/** Options for {@link ZooworkClient.streamEvents}. */
export interface StreamEventsOptions {
  signal?: AbortSignal
}

/**
 * When a schedule fires: cron expression, everyMs interval in milliseconds (optional
 * anchorMs), or an ISO instant in at. The everyMs contract is source-reviewed; it was
 * previously misdeclared as every. Use everyMs explicitly: the SDK does not convert units
 * or rename the obsolete every field at runtime.
 *
 * Cron is a five-field expression, with the timezone in `tz`. Do not use macros such as `@daily` or
 * a `CRON_TZ=` prefix: the API does not reject them, but they are not the supported form. Overlap
 * is fixed to SKIP server-side, so a fire that lands on a still-running one is dropped, not queued.
 */
export type ScheduleSpec =
  | { kind: 'cron'; expr: string; tz?: string; [k: string]: unknown }
  | { kind: 'every'; everyMs: number; anchorMs?: number; tz?: string; [k: string]: unknown }
  | { kind: 'at'; at: string; tz?: string; [k: string]: unknown }

/** What a schedule does when it fires. `agentTurn` is the one the management plane accepts. */
export interface SchedulePayload {
  kind: 'agentTurn' | string
  message?: string
  /**
   * Evaluate-revise-finalize gate for THIS job — overrides the agent-level default, and an
   * explicit `null` opts this job out of that default. Cron fires only. Staging-verified
   * 2026-08-14 (201, read back verbatim). See {@link OutcomeConfig}.
   */
  outcome?: OutcomeConfig | null
  /**
   * Thinking level for THIS job's turns, outranking the Agent's `model.thinking`. Only an
   * `agentTurn` payload honours it. On an update it has three states: omit it (or send an empty or
   * whitespace-only string) to keep the stored value, send `null` to clear it so the job follows
   * the Agent again, or send a level to set it. The server trims and lowercases a new value and
   * normalizes legacy spellings (`xhigh`, `minimal`, `adaptive` become `max`, `low`, `medium`);
   * a stored value written back unchanged stays as is, so a job stored before this change may
   * still read back a legacy spelling.
   */
  thinking?: ThinkingLevel | null
  [k: string]: unknown
}

export interface ScheduleInput {
  /** Caller-chosen id, `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`. Re-creating it with a DIFFERENT definition is 409. */
  schedule_id: string
  schedule: ScheduleSpec
  payload: SchedulePayload
  jobKind?: string
  /**
   * Where the turn runs. Omit for `isolated` (a fresh session per fire); `session:<id>` targets
   * an existing session of this agent. `current` is agent-only and rejected here. IMMUTABLE
   * after create — see {@link ScheduleUpdate}.
   */
  sessionTarget?: 'isolated' | string
  /** `{ mode: 'none' }` or a typed `announce`. Webhook delivery is rejected. */
  delivery?: { mode: 'none' | 'announce' | string; [k: string]: unknown }
  enabled?: boolean
  deleteAfterRun?: boolean
  [k: string]: unknown
}

/**
 * The PUT body. Same vocabulary as {@link ScheduleInput}, minus the fields the server owns.
 *
 * The six `never` fields below are the six ways a caller loses time here, and every one of
 * them is something a `getSchedule()` result contains — which is why they are compile errors
 * rather than runtime surprises. `updateSchedule` also strips them at runtime, so a JavaScript
 * caller round-tripping a read still succeeds. Staging-verified 2026-08-07.
 */
export interface ScheduleUpdate {
  /** The cadence, in the INPUT vocabulary. `{ kind: 'cron', expr, tz }` — verified to apply. */
  schedule?: ScheduleSpec
  payload?: SchedulePayload
  jobKind?: string
  /** Immutable. Sending it back — even unchanged — is `400 sessionTarget is immutable`. */
  sessionTarget?: never
  /**
   * The READ shape of the cadence. Accepted with a 200 and then SILENTLY IGNORED — a PUT
   * carrying `scheduleSpec: { cronExpressions: ['45 9 * * *'] }` leaves the old expression in
   * place while any sibling field in the same body applies. Send `schedule` instead.
   */
  scheduleSpec?: never
  /** Server-derived: `400 execution, originMetadata, creatorPrincipalRef, and contextSnapshot are server-derived`. */
  execution?: never
  /** Server-derived — same 400 as `execution`. */
  originMetadata?: never
  /** Server-derived — same 400 as `execution`. */
  contextSnapshot?: never
  /** Server-derived — same 400 as `execution`. */
  creatorPrincipalRef?: never
  delivery?: { mode: 'none' | 'announce' | string; [k: string]: unknown }
  enabled?: boolean
  deleteAfterRun?: boolean
  [k: string]: unknown
}

/**
 * A schedule as the API spells it — and it spells it three ways, staging-verified 2026-08-07.
 *
 * NOTHING YOU SENT COMES BACK UNDER THE NAME YOU SENT IT. The write shape ({@link ScheduleInput})
 * and the read shape are different documents:
 *
 *  - `schedule: { kind: 'cron', expr, tz }` is stored and read back as
 *    {@link ScheduleRecord.scheduleSpec} — `{ timezoneName, catchupWindowMs, cronExpressions[] }`.
 *    There is no `schedule` key on any read. Reach for `scheduleSpec.cronExpressions[0]`.
 *  - `sessionTarget: 'isolated'` is read back as `execution: { kind: 'isolated' }`. There is no
 *    `sessionTarget` key on any read either.
 *  - `scheduleId` is the FULLY-QUALIFIED name `cron/{computer_id}/{agent_id}/{schedule_id}`, not
 *    the id you chose. Your id is `name`.
 *
 * Create receipts include the public `schedule_id` and snake_case `schedule_name`; `GET /schedules/{id}` answers the camelCase projection below; `GET /schedules`
 * answers the raw Temporal describe (`spec` / `state` / `memo` / `next_action_times`) with the
 * camelCase projection merged on top. Read defensively and match on what you find.
 */
export interface ScheduleRecord {
  /** Public opaque id, also present on create receipts. */
  schedule_id?: string
  /** FULLY-QUALIFIED: `cron/{computer_id}/{agent_id}/{schedule_id}`. Not the id you passed in. */
  scheduleId?: string
  /** The `schedule_id` you chose. This is the one you pass back to get/update/delete. */
  name?: string
  computerId?: string
  agentId?: string
  apiAgentId?: string
  /** snake_case, from the create/trigger receipts: `cron/{computer_id}/{agent_id}/{schedule_id}`. */
  schedule_name?: string
  /**
   * The NORMALIZED cadence — what `ScheduleInput.schedule` became. Read-only: sending it back on
   * a PUT is silently ignored (see {@link ScheduleUpdate.scheduleSpec}).
   */
  scheduleSpec?: {
    timezoneName?: string
    catchupWindowMs?: number
    cronExpressions?: string[]
    [k: string]: unknown
  }
  /** Where the turn runs — what `ScheduleInput.sessionTarget` became. `{ kind: 'isolated' }`, etc. */
  execution?: { kind?: string; sessionId?: string; [k: string]: unknown }
  payload?: SchedulePayload
  jobKind?: string
  delivery?: Record<string, unknown>
  enabled?: boolean
  deleteAfterRun?: boolean
  /** Server-derived, and rejected on the way back in — see {@link ZooworkClient.updateSchedule}. */
  originMetadata?: Record<string, unknown>
  /** Server-derived, and rejected on the way back in. */
  contextSnapshot?: unknown[]
  origin?: string
  consecutiveErrors?: number
  createdAt?: string
  updatedAt?: string
  /** `GET /schedules` (list) only: the raw Temporal describe, in a different vocabulary again. */
  spec?: Record<string, unknown>
  /** List only. `{ paused, note }` — NOT the lifecycle state, and unrelated to `enabled`. */
  state?: { paused?: boolean; note?: string; [k: string]: unknown }
  /** List only. Carries the un-qualified `schedule_id` at `memo.schedule_id`. */
  memo?: Record<string, unknown>
  /** List only. The next few fire instants, ISO 8601, in UTC. */
  next_action_times?: string[]
  [k: string]: unknown
}

/**
 * One past fire. `runs[]` mixes TWO ROW SHAPES and you have to switch on `source` to read one —
 * staging-verified 2026-08-07, where a single `listScheduleRuns` returned both:
 *
 *  - `source: 'temporal'` — a DISPATCH record: `scheduled_at` / `taken_at` / `workflow_id` /
 *    `temporal_run_id`. It says a workflow was handed the fire, and nothing about the outcome.
 *  - `source: 'run_projection'` — an OUTCOME record: `fired_at` / `status` / `consecutive_errors`.
 *    This is the only row that carries `status` (e.g. `skipped` for a fire against a disabled
 *    schedule).
 *
 * Source-reviewed additions can include session_id when the fire has a known session.
 * It is optional, not proof of success, and may be absent for command jobs or an unlinked
 * fire. Older recordings above omit it. Without it, list the agent's sessions and match
 * channel: 'cron' with the session_key prefix agent:{agent_id}:cron:{schedule_id}:.
 */
export interface ScheduleRun {
  /** Which projection this row came from. Decides which of the field groups below is populated. */
  source?: 'temporal' | 'run_projection' | string
  linked_by?: string
  run_id?: string
  trigger?: string
  /** Present only when a session can be associated with this fire. */
  session_id?: string

  // ── source: 'run_projection' ──
  /** Un-qualified `schedule_id`. */
  schedule_id?: string
  fired_at?: string
  /** e.g. `skipped`. Present on `run_projection` rows only — a `temporal` row has no status. */
  status?: string
  consecutive_errors?: number

  // ── source: 'temporal' ──
  /** When the fire was due. */
  scheduled_at?: string
  /** When the worker picked it up. */
  taken_at?: string
  /** `{schedule_name}-workflow-{ISO instant}`. */
  workflow_id?: string
  temporal_run_id?: string

  [k: string]: unknown
}

/** The exact resolution vocabulary. Anything else is a 400. */
export type ApprovalDecision = 'allow-once' | 'allow-always' | 'deny'

/**
 * A tool call parked on a human decision.
 *
 * Fields below are source-reviewed; the existing live recordings have empty lists.
 * A resolve receipt can have signaled:true while status is still pending: acceptance is not
 * completion of the tool or run. Verify the resulting state separately.
 */
export interface ApprovalRecord {
  run_id?: string
  tool_call_id?: string
  resolution_channel?: string
  approval_id?: string
  session_id?: string
  tool_name?: string
  status?: string
  arguments_preview?: string
  stake?: unknown
  requested_at?: string
  timeout_at?: string
  allowed_decisions?: ApprovalDecision[]
  resolved_by?: string
  resolved_at?: string
  signaled?: boolean
  decision?: ApprovalDecision
  /** Legacy compatibility field; current source projects requested_at instead. */
  created_at?: string
  [k: string]: unknown
}

export type CustomToolCallStatus = 'pending' | 'completed' | 'timeout' | 'cancelled' | string

/** One application-executed custom-tool call. Unknown response fields are preserved. */
export interface CustomToolCallRecord {
  run_id?: string
  resolution_channel?: string
  call_id: string
  session_id: string
  tool_call_id: string
  name: string
  input: Record<string, unknown>
  status: CustomToolCallStatus
  requested_at: string
  timeout_at?: string
  resolved_by?: string
  resolved_at?: string
  is_error?: boolean
  /** Resolve receipt: true when a pending call was signaled, false when it was already terminal. */
  signaled?: boolean
  [k: string]: unknown
}

/** Artifact lifecycle. Only a `ready` row carries a resolvable `url`. */
export type ArtifactStatus = 'pending' | 'ready' | 'failed' | 'deleted' | string

/**
 * A file in the Agent's Artifact library, delivered during a turn with `deliver_files`
 * (`artifact_publish` on legacy deployments). A file delivered from `/workspace` is a copy.
 * The source file stays in the workspace.
 *
 * `url` is a revocable bearer capability — treat it like a secret, and expect its lifetime to
 * be deployment policy (staging hands out 24-hour presigned GETs).
 */
export interface ArtifactRecord {
  artifact_id: string
  agent_id?: string
  session_id?: string
  run_id?: string
  turn?: number
  /** Where in `/workspace` it was published from. */
  source_path?: string
  file_name?: string
  content_type?: string
  size?: number
  sha256?: string
  status?: ArtifactStatus
  /** Absent until the upload finalizes — a row without it answers `409 artifact_not_ready` to download. */
  url?: string
  created_at?: string
  finalized_at?: string | null
  deleted_at?: string | null
  [k: string]: unknown
}

/** One page of artifacts. `has_more` is real — this list DOES tell you when it truncated. */
export interface ArtifactPage {
  artifacts: ArtifactRecord[]
  page?: number
  has_more?: boolean
  [k: string]: unknown
}

/** `getConversationAttachmentUrl` result. The URL is a bearer credential for one file. */
export interface ConversationAttachmentUrl {
  url: string
  [k: string]: unknown
}

/**
 * `getSystemPrompt` result: the pin as declared, and what is actually in effect.
 *
 * `declaration: null` together with `effective.source: 'legacy'` marks a pre-templates agent
 * still on virtual legacy behavior — only an explicit engine-side upgrade migrates those.
 * Agents created after templates landed carry a real declaration from birth.
 */
export interface SystemPromptInfo {
  agent_id?: string
  config_version?: number
  declaration?: SystemPromptDeclaration | null
  /** Rendered-template metadata (source/profile/version/hashes…), or the virtual-legacy marker. */
  effective?: Record<string, unknown>
  [k: string]: unknown
}

/**
 * The runtime facts `previewSystemPrompt` assembles from. The required ones are required by
 * the engine — omitting any is a 400 naming it.
 */
export interface SystemPromptPreviewInput {
  /** Must equal the agent's CURRENT `status.config_version`, or the answer is `409 config_version_changed`. */
  config_version: number
  now_ms: number
  session_id: string
  model_display: string
  workspace_dir: string
  tool_names: string[]
  channel?: string
  chat_type?: string
  session_key?: string
  subagent?: { role?: string; taskName?: string }
  [k: string]: unknown
}

export interface SystemPromptPreview {
  agent_id?: string
  config_version?: number
  /** The assembled prompt, verbatim. */
  system_prompt?: string
  char_count?: number
  /** One hash per functional slot on a templated agent; `null` when legacy assembly produced no slots. */
  slot_hashes?: Record<string, string> | null
  /** Always `[]` — the preview never reads the transcript. */
  transcript?: unknown[]
  [k: string]: unknown
}

/** `upgradeSystemPrompt` receipt: the new pin and the version bump it cost. */
export interface SystemPromptUpgrade {
  agent_id?: string
  /** The NEW config version — the upgrade writes a config change like any other. */
  config_version?: number
  declaration?: SystemPromptDeclaration
  template_hash?: string
  [k: string]: unknown
}

/**
 * An Environment build spec. The top level accepts EXACTLY these four keys — any other key is
 * `400 invalid_environment_config`, which is why this type has no index signature.
 *
 * Package install order is fixed apt → npm → pip. Files land under
 * `/opt/zooclaw/environment/`, and a top-level `bin/*` marked executable is linked into
 * `/usr/local/bin`. No user-defined secrets, env vars, or start hooks — the platform injects
 * its own runtime credentials for built-in skills, but that layer is internal and not
 * extensible.
 */
export interface EnvironmentConfig {
  packages?: { apt?: string[]; npm?: string[]; pip?: string[] }
  files?: { path?: string; contentBase64?: string; upload_id?: string; executable?: boolean }[]
  build?: { script?: string; verify_script?: string }
  /**
   * Omitted means `{ type: 'unrestricted' }` — the sandbox reaches the whole internet by
   * default. `allowed_hosts` is accepted only with `type: 'limited'`.
   */
  networking?: { type: 'unrestricted' | 'limited'; allowed_hosts?: string[] }
}

export interface EnvironmentResource {
  name: string
  description?: string
  /** Supply to create a new version lineage under an existing id; omit to mint one. */
  environment_id?: string
  config: EnvironmentConfig
  [k: string]: unknown
}

/**
 * An Environment row. Staging-verified 2026-08-07.
 *
 * THE TWO VERSION NUMBERS ARE NOT THE SAME NUMBER, and picking the wrong one pins an agent to a
 * build that does not exist yet: `latest_version` is the newest version that has been CREATED
 * (it is `1` the instant you create an Environment, while that version is still `queued`), and
 * `latest_ready_version` is the newest one that finished building — `null` until a build lands.
 * Pin `latest_ready_version`, or `createAgent` answers `409 environment_not_ready`.
 *
 * There is no `state` here and no nested `ownership`: lifecycle is `status`
 * (`active` / `archived`) and the tenant is flat, as `scope` + `org_id`.
 */
export interface EnvironmentRecord {
  environment_id: string
  name?: string
  description?: string
  scope?: 'org' | string
  org_id?: string
  /** `active` | `archived`. */
  status?: string
  /** Newest version CREATED — may still be building. Not safe to pin. */
  latest_version?: number | null
  /** Newest version that reached `ready`. `null` until a build finishes. Pin THIS. */
  latest_ready_version?: number | null
  created_by?: string
  created_at?: string
  updated_at?: string
  /** Set once archived; `null` while active. */
  archived_at?: string | null
  /** CREATE ONLY: the first version, inline — no follow-up `getEnvironmentVersion` needed to see it. */
  version?: EnvironmentVersionRecord
  [k: string]: unknown
}

/**
 * One immutable Environment version's build state. Builds can be queued, submitting, building,
 * verifying, partial_ready, ready or failed. partial_ready means some resource classes are
 * ready; others may still be building or may have failed. It is not by itself a success/failure
 * verdict for your selected class. Poll with a deadline; optionally read that resourceClass
 * and re-read the aggregate before drawing a conclusion.
 *
 * THE FIELD IS `status`, NOT `state` — staging-verified 2026-08-07. A poll loop written against
 * `state` compares `undefined` to `'ready'` forever and never terminates, which is precisely the
 * hang this note exists to prevent.
 */
export interface EnvironmentVersionRecord {
  environment_id?: string
  version?: number
  /** Build status; partial_ready may be transient or a partial terminal result. */
  status?: 'queued' | 'submitting' | 'building' | 'verifying' | 'partial_ready' | 'ready' | 'failed' | string
  /** The normalized config this version was built from — not the one you posted verbatim. */
  config?: EnvironmentConfig
  base_environment_id?: string
  base_version?: number
  source_hash?: string
  spec_hash?: string
  e2b_template_name?: string | null
  e2b_template_id?: string | null
  /** `null` until the build reaches `ready`. */
  e2b_build_id?: string | null
  /** `null` until the build reaches `ready`. */
  template_ref?: string | null
  /** The exact base-image build this version layers on — recorded 2026-08-14, new on the wire. */
  base_template_ref?: string | null
  /** Which phase failed, on `status: 'failed'`. */
  failure_stage?: string | null
  failure_message?: string | null
  created_by?: string
  created_at?: string
  ready_at?: string | null
  [k: string]: unknown
}

/** `POST /agents/{id}/exec` result. A failed command still arrives here, not as a rejection. */
export interface ExecResult {
  /** Non-zero means the COMMAND failed. The HTTP call succeeded regardless. */
  exit_code: number
  stdout: string
  stderr: string
}

/** What {@link ZooworkClient.uploadFile} wrote. */
export interface UploadFileResult {
  /** Absolute path of the file in the sandbox. */
  path: string
  /** Bytes written. */
  size: number
  /** Lowercase hex SHA-256 of the content, verified inside the sandbox. */
  sha256: string
}

/**
 * What {@link ZooworkClient.wake} answered.
 *
 * @deprecated The API removed `POST /v1/agents/{id}/wake`
 * (SerendipityOneInc/zooclaw-engine#3268), so nothing returns this any more. Use
 * {@link ZooworkClient.triggerSchedule} or {@link ZooworkClient.createSchedule} instead.
 */
export interface WakeResult {
  mode: 'now' | 'next-heartbeat' | string
  /** The reminder was written to the pending queue. */
  queued: boolean
  /** `mode: 'now'` only — whether the heartbeat schedule was actually kicked. */
  triggered: boolean
}

export type { SessionEvent } from './events.js'

/** The input of {@link ZooworkClient.createSession}, without the beta Vault fields ({@link SessionVaultFields}). */
export interface SessionCreateInput {
  initial_events?: OutboundEvent[]
  metadata?: Record<string, unknown>
  runtime_mode?: 'active'
  idle_compaction?: boolean | null
  /**
   * Isolation mode, fixed for the Session's life. Omitted: `shared`. `session` without Vault fields
   * is 400 `isolation_unavailable` on a deployment that has not enabled Session isolation.
   * `session` separates this Session's workspace, Memory, Artifacts and file references; it does
   * not isolate the Agent owner's platform identity, GitHub, browser logins or model billing
   * permissions from model-driven sandbox code.
   */
  isolation?: SessionIsolation
}

/**
 * The Vault fields (all but `isolation`) ruled out, so a value that carries them, not only an object
 * literal, cannot take the overload whose idempotency key is optional.
 */
type NoVaultFields = { [K in Exclude<keyof SessionVaultFields, 'isolation'>]?: never }

export interface ZooworkClient extends DeveloperApi, VaultApi {
  readonly apps: AppsApi
  readonly mcpServers: McpServersApi
  listModels(): Promise<ModelInfo[]>

  // ── agents ──
  /**
   * Create an agent. The gateway derives ownership from your API key and always skips the
   * interactive onboarding interview — the agent answers your first message directly.
   * Ownership is derived from the key. Omit caller-supplied ownership.
   */
  createAgent(input: { resource: AgentResource; ownership?: Ownership }, idempotencyKey?: string): Promise<AgentRecord>
  /** Create a Build Agent and its Build session. Reuse the key for the same creation. */
  createBuildAgent(input: BuildAgentInput, idempotencyKey: string): Promise<BuildAgentCreated>
  /** Read the current working and effective revisions and their apply status. */
  getBuild(agentId: string): Promise<BuildSummary>
  /** Open or retrieve this Agent's single Build session. */
  openBuildSession(agentId: string): Promise<BuildSession>
  /** Read a Build turn's result using the run ID from the session events. */
  getBuildRun(agentId: string, runId: string): Promise<BuildRun>
  /** Retry applying the Working Revision, optionally confirming its Environment rebuild. */
  retryBuildApply(agentId: string, idempotencyKey: string, options?: BuildApplyOptions): Promise<BuildApply>
  publishBuild(agentId: string, input: PublishBuildInput): Promise<PublishedBuild>
  createShareLink(agentId: string, idempotencyKey: string): Promise<ShareLinkCreated>
  listShareLinks(agentId: string): Promise<ShareLink[]>
  revokeShareLink(agentId: string, shareId: string): Promise<void>
  previewInstall(token: string): Promise<AgentInstallPreview>
  installSharedAgent(token: string, expectedSourceRevisionId: string, idempotencyKey: string): Promise<InstalledAgent>
  listInstalledAgents(input?: InstalledAgentQuery): Promise<InstalledAgentPage>
  updateInstalledAgent(agentId: string, input: UpdateInstalledAgentInput, idempotencyKey: string): Promise<InstalledAgentUpdateStatus>
  getUpdateStatus(agentId: string): Promise<InstalledAgentUpdateStatus>
  /** List the Build Agent's saved revisions. */
  listRevisions(agentId: string): Promise<AgentRevisionList>
  /** Read the unified diff between a saved revision and its parent. */
  getRevisionDiff(agentId: string, revisionId: string): Promise<AgentRevisionDiff>
  /**
   * List Agents within the key's Project and applicable owner visibility. Labels filter
   * declared labels, and page size is 100. Reads by id still recheck authorization;
   * a colleague's Agent is not automatically accessible.
   *
   * `await listAgents()` returns one {@link AgentPage}; read `.data` for its agents and
   * `.next_page` / `.hasNextPage()` for continuation. `for await (const agent of listAgents())`
   * automatically fetches subsequent pages. Breaking the loop stops further requests.
   */
  listAgents(opts?: AgentListParams): AgentPagePromise
  getAgent(agentId: string): Promise<AgentRecord>
  /** PUT declared sections. Ownership-only changes do not bump config_version.
   * Pass optional expected_config_version as a positive integer in sections for an atomic
   * version precondition. A mismatch returns 409 active_config_changed without applying
   * the update; re-read and recompute the change before retrying. Omit it for last-write-wins
   * updates. The precondition is not stored in declared configuration. */
  updateAgent(agentId: string, sections: Record<string, unknown>): Promise<AgentRecord>
  /**
   * Soft delete: the agent stops resolving on the API, but this is not a resource purge.
   * The first public-API deletion returns 204; repeating it returns 404. A 404 can also
   * hide an inaccessible resource, so cleanup retries must retain the original key scope.
   * On gateway releases that carry the channels surface, a successful delete also
   * best-effort disables the agent's bound channels — a failure there never turns the
   * delete into an error, so a chat binding can in rare cases outlive its agent.
   */
  deleteAgent(agentId: string): Promise<void>
  /**
   * Flip `desired_state` to `running` — the precondition for every session call.
   * A successful response can contain warnings. A non-2xx response still throws ZooworkError;
   * warnings are not guaranteed on each start/stop and are not a substitute for error handling.
   */
  startAgent(agentId: string): Promise<{ warnings: string[] }>
  /**
   * Request stopped state. Dependency failures can reject after desired_state changes.
   * Read back and reconcile; desired_state alone does not prove all runtime work is cleaned up.
   * A successful response's warnings and a rejected HTTP call are different outcomes.
   */
  stopAgent(agentId: string): Promise<{ warnings: string[] }>
  /**
   * Poll until `status.desired_state === 'running'`, then hand back that projection.
   *
   * READ THIS BEFORE WRITING YOUR OWN LOOP. `desired_state` is the only readiness signal.
   * Polling `status.actual_state` for `'running'` is the documented way to hang forever:
   * `running` is not one of its values (an enabled Agent reports `active`). Every hand-rolled
   * readiness loop we have seen gets this wrong.
   *
   * Defaults: 30s budget, 500ms between polls — start is sub-second on staging, so the budget
   * is for a bad day, not the normal one. On timeout it throws a {@link ZooworkError} with
   * `status: 408` / `type: 'timeout'`; on abort, `status: 0` / `type: 'aborted'`. Both are
   * synthesized locally — the server never sends either.
   *
   * Both bounds cover an IN-FLIGHT poll, not just the gap between polls: each request carries a
   * signal that fires on the caller's `signal` or on whatever is left of the budget. A gateway
   * that accepts the connection and then never answers therefore ends this wait on schedule
   * instead of hanging it (`fetch` imposes no timeout of its own).
   */
  waitUntilRunning(agentId: string, opts?: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal }): Promise<AgentRecord>
  /** Skills already attached to the agent, resolved and merged. `verbose` includes ineligible/excluded entries. */
  listAgentSkills(agentId: string, opts?: { verbose?: boolean }): Promise<AgentSkill[]>
  /**
   * Attach a visible Skill by id. Platform keys can attach global, same-org org,
   * same-Project project, and eligible owner-personal Skills. Binding a visible Skill
   * does not grant permission to publish its versions or delete its registry record.
   * Work service tokens retain their org/personal visibility rules.
   */
  putAgentSkill(agentId: string, skillId: string, opts?: { enabled?: boolean; versionPin?: number | null }): Promise<{ config_version?: number; warnings?: string[] }>
  deleteAgentSkill(agentId: string, skillId: string): Promise<void>

  // ── channels (deprecated) ──
  //
  // Deprecated. With a channel, chat messages reach the Agent without passing through your
  // backend, so the application cannot check the sender, choose the Session's isolation, attach a
  // Vault, or run its own custom tools for that conversation. Connect the chat platform from your
  // backend and create ordinary Sessions there instead:
  // https://zoowork.ai/docs/en/build/sessions#chat-platforms.
  // Existing connections keep working; the methods below are unchanged.
  //
  // Bind chat platforms to an API-created agent, so the same agent that answers your
  // `/sessions` calls also answers people in a chat app. Two paths in: the QR flow
  // (`startChannelSetup` → show the URI → poll), which Feishu/Lark, WeCom and WeChat have, and
  // `addChannel` with explicit platform credentials in `config`, which is Slack's only path and
  // WeChat's forbidden one. One caveat worth designing for: a chat conversation and an API
  // session are SEPARATE sessions with separate context — binding a channel does not let your
  // API calls see what the agent said in the chat app, or vice versa.
  //
  // Staging-verified 2026-08-28 (the QR flows for WeCom and WeChat, gateway PR #3512) on top of
  // 2026-08-25 (the rest, PR #3502). A deployment WITHOUT those releases answers the engine
  // passthrough 404 (`{error:{type:'not_found'}}`) rather than this family's own
  // `{code, detail}` — that envelope difference is how you tell "not deployed here" from
  // "not found".
  //
  // Four distinct 404 codes, and they send you to different fixes:
  //   `channel.{feishu,wecom,weixin}_session_not_found` — the QR session is gone or was
  //                                       cancelled; start a new one
  //   `channel.not_found`               — the agent has no binding on that platform
  //   `service_api.not_found`           — unknown agent, or unknown action on the path

  /**
   * Channels currently bound to the agent. Empty for a pure API agent.
   *
   * Lists the platforms in {@link ChannelPlatform}. The deployment's own internal channels are
   * filtered out server-side and never appear here.
   *
   * @deprecated Channels are deprecated. Connect the chat platform from your backend and create
   * Sessions there; see https://zoowork.ai/docs/en/build/sessions#chat-platforms.
   */
  listChannels(agentId: string): Promise<AgentChannel[]>
  /**
   * Bind a channel from explicit platform config (the non-QR path) — `config` carries the
   * platform's own credential keys. Answers the created channel (HTTP 201). This is the ONLY
   * path for Slack, an alternative to the QR flow for Feishu and WeCom, and refused outright
   * for WeChat (`400 channel.weixin_setup_required`). See {@link AddChannelPlatform}.
   *
   * **It is idempotent, not an upsert.** Re-posting an identical body for the same
   * `platform` + `account` answers `201` again and replays the binding you already have — it
   * neither creates a second channel nor overwrites the first. That same pair with a DIFFERENT
   * `config` answers `409 channel.conflict`, so rotating credentials means
   * {@link removeChannel} and then a fresh `addChannel`; a plain re-add fails
   * (staging-verified 2026-08-25).
   *
   * ⚠️ **201 means STORED, not WORKING.** Credentials are not validated at bind time: a channel
   * created from deliberately bogus credentials still answered 201 with `health: 'unknown'`,
   * `status: 'configured'`, and only turned `health: 'unhealthy'` / `status: 'error'` moments
   * later (staging-verified 2026-08-25). Read the verdict from `health`/`status` on a follow-up
   * {@link listChannels}; treating the 201 as success ships a silently broken binding.
   *
   * @deprecated Channels are deprecated. Connect the chat platform from your backend and create
   * Sessions there; see https://zoowork.ai/docs/en/build/sessions#chat-platforms.
   */
  addChannel(agentId: string, input: AddChannelInput): Promise<AgentChannel>
  /**
   * Change `dm_policy` / `group_policy` / `enabled` and the {@link ChannelInteractionInput} settings
   * on one bound platform account, and get the channel back in its NEW state. Pass
   * `expected_config_version` from `interaction_settings.config_version`; a concurrent settings
   * write makes it `409 channel.settings_conflict`.
   *
   * `enabled: false` is not just a flag: it was observed moving `status` to `'disabled'` and
   * resetting `health` to `'unknown'`. Updating a platform with no binding answers
   * `404 channel.not_found`.
   *
   * @deprecated Channels are deprecated. Connect the chat platform from your backend and create
   * Sessions there; see https://zoowork.ai/docs/en/build/sessions#chat-platforms.
   */
  updateChannel(agentId: string, platform: string, input?: UpdateChannelInput): Promise<AgentChannel>
  /**
   * Unbind one platform account (server default account: `'default'`).
   *
   * Idempotent, unlike {@link updateChannel}: removing a binding that is not there answers
   * `200 { ok: true }` rather than `404 channel.not_found`.
   *
   * @deprecated Channels are deprecated. Connect the chat platform from your backend and create
   * Sessions there; see https://zoowork.ai/docs/en/build/sessions#chat-platforms.
   */
  removeChannel(agentId: string, platform: string, opts?: { account?: string }): Promise<void>
  /**
   * Start a QR registration on one of the three guided platforms. YOU own the UI: render the
   * URI the session answers (`verification_uri_complete` for Feishu, `qrcode_url` for WeCom and
   * WeChat) and drive the poll loop — {@link waitForChannelSetup} does the loop part for you.
   *
   * What each platform reads from `input`, and what it answers, is in
   * {@link GuidedSetupPlatform}; the short version is that only Feishu takes `brand`, only
   * Feishu and WeCom take `account`, and only Feishu sends back a `poll_interval`.
   *
   * For Feishu, `brand` picks the real host — `'feishu'` answers an `open.feishu.cn` URI,
   * `'lark'` an `open.larksuite.com` one — so it has to match the workspace the person will
   * approve it in.
   *
   * An Agent that already has a Feishu or WeCom connection answers `409 channel.conflict` here,
   * before any QR is issued; remove the connection first. WeChat instead replaces the Agent's
   * connection when the new scan completes. On Feishu, approving the scan registers a NEW app in
   * that workspace. The binding is written by the poll that observes the confirmation, so keep
   * polling while the person scans.
   *
   * @deprecated Channels are deprecated. Connect the chat platform from your backend and create
   * Sessions there; see https://zoowork.ai/docs/en/build/sessions#chat-platforms.
   */
  startChannelSetup(agentId: string, platform: GuidedSetupPlatform, input?: ChannelSetupInput): Promise<ChannelSetupSession>
  /**
   * One poll of a setup session. `status: 'pending'` means keep going; a cancelled session
   * answers `404 channel.{platform}_session_not_found` rather than a terminal status, so a
   * hand-rolled loop must treat that 404 as an end condition, not as a transport error.
   *
   * @deprecated Channels are deprecated. Connect the chat platform from your backend and create
   * Sessions there; see https://zoowork.ai/docs/en/build/sessions#chat-platforms.
   */
  pollChannelSetup(agentId: string, platform: GuidedSetupPlatform, sessionId: string): Promise<ChannelPollResult>
  /**
   * Abandon a setup session. Afterwards polling it answers `404 channel.{platform}_session_not_found`.
   *
   * @deprecated Channels are deprecated. Connect the chat platform from your backend and create
   * Sessions there; see https://zoowork.ai/docs/en/build/sessions#chat-platforms.
   */
  cancelChannelSetup(agentId: string, platform: GuidedSetupPlatform, sessionId: string): Promise<void>
  /**
   * Poll a setup session until it leaves `pending`, then hand back that terminal poll.
   * A status the server reports in the body — `success` / `expired` / `denied` / `error` — is
   * RETURNED, not thrown: "the person rejected it" is an outcome, not an exception.
   *
   * But a session can also stop existing, and then polling answers
   * `404 channel.{platform}_session_not_found`, which surfaces here as a thrown
   * {@link ZooworkError} carrying that `type`. Confirmed for a cancelled session on all three
   * platforms (staging 2026-08-28); whether a session that simply runs past `expires_in`
   * reports `status: 'expired'` in a 200 or disappears into this 404 was NOT observed — handle
   * both.
   *
   * Pacing follows the server's `poll_interval` when present (Feishu sends 5s; WeCom and WeChat
   * send none and fall back to the same 5s). The default budget is 600s, which matches Feishu's
   * `expires_in` but is twice WeCom's and WeChat's 300s — pass the session's own value when you
   * have it. On timeout it throws `status: 408` / `type: 'timeout'`; on abort, `status: 0` /
   * `type: 'aborted'` — both synthesized locally, and every in-flight poll is bounded the way
   * {@link waitUntilRunning} bounds its polls. `onPoll` fires after every poll, terminal one
   * included, for progress UI.
   *
   * @deprecated Channels are deprecated. Connect the chat platform from your backend and create
   * Sessions there; see https://zoowork.ai/docs/en/build/sessions#chat-platforms.
   */
  waitForChannelSetup(
    agentId: string,
    platform: GuidedSetupPlatform,
    sessionId: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal; onPoll?: (poll: ChannelPollResult) => void },
  ): Promise<ChannelPollResult>
  /**
   * Feishu-only spelling of {@link startChannelSetup}, kept for callers written against 0.3.x–0.4.x.
   *
   * @deprecated Channels are deprecated. Connect the chat platform from your backend and create
   * Sessions there; see https://zoowork.ai/docs/en/build/sessions#chat-platforms.
   */
  startFeishuSetup(agentId: string, input?: ChannelSetupInput): Promise<FeishuSetupSession>
  /**
   * Feishu-only spelling of {@link pollChannelSetup}.
   *
   * @deprecated Channels are deprecated. Connect the chat platform from your backend and create
   * Sessions there; see https://zoowork.ai/docs/en/build/sessions#chat-platforms.
   */
  pollFeishuSetup(agentId: string, sessionId: string): Promise<ChannelPollResult>
  /**
   * Feishu-only spelling of {@link cancelChannelSetup}.
   *
   * @deprecated Channels are deprecated. Connect the chat platform from your backend and create
   * Sessions there; see https://zoowork.ai/docs/en/build/sessions#chat-platforms.
   */
  cancelFeishuSetup(agentId: string, sessionId: string): Promise<void>
  /**
   * Feishu-only spelling of {@link waitForChannelSetup}.
   *
   * @deprecated Channels are deprecated. Connect the chat platform from your backend and create
   * Sessions there; see https://zoowork.ai/docs/en/build/sessions#chat-platforms.
   */
  waitForFeishuSetup(
    agentId: string,
    sessionId: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal; onPoll?: (poll: ChannelPollResult) => void },
  ): Promise<ChannelPollResult>

  // ── system prompt ──
  /**
   * The agent's system-prompt pin and the rendered template in effect. Staging-verified
   * 2026-08-14 — a fresh agent answers a real `declaration` (`{source:'platform',version:1}`),
   * a pre-templates agent answers `declaration: null` with a virtual-legacy `effective`.
   */
  getSystemPrompt(agentId: string): Promise<SystemPromptInfo>
  /**
   * Assemble the EXACT prompt for a given set of runtime facts, without touching any session.
   * Deterministic for fixed inputs (`transcript` is always `[]`), and `slot_hashes` names each
   * template slot for diffing. `config_version` must be the agent's CURRENT one.
   * Staging-verified 2026-08-14; the raw `:` in `system-prompt:preview` passes the gateway.
   */
  previewSystemPrompt(agentId: string, input: SystemPromptPreviewInput): Promise<SystemPromptPreview>
  /**
   * Move the system-prompt pin — the ONE write that does, since nothing else ever follows a
   * later platform activation. Omit `template_version` to upgrade to the currently ACTIVE
   * platform version; pass one to pin a specific immutable version.
   *
   * `expected_config_version` is REQUIRED and it is a real CAS: it must equal the agent's
   * current `status.config_version` or the answer is `409 config_version_changed` — read
   * fresh, then upgrade. The 200 receipt carries the NEW `config_version` (the upgrade is a
   * config write like any other) plus the pinned `declaration` and `template_hash`.
   *
   * Staging-verified 2026-08-14, the day gateway fix #3387 opened the `{id}:verb` route
   * grammar (this route was 404 through the gateway until then — do not expect it on older
   * gateway deployments).
   */
  upgradeSystemPrompt(
    agentId: string,
    input: { expected_config_version: number; template_version?: number },
  ): Promise<SystemPromptUpgrade>

  // ── skill registry (bring your own skill) ──
  /**
   * Upload a skill package as a zip. One call creates the skill row AND version 1.
   *
   * THE RULE THAT COSTS EVERYONE THEIR FIRST ATTEMPT: the zip's single top-level directory name
   * must equal the `name` in `SKILL.md`'s frontmatter (compared case- and underscore-
   * insensitively), or the whole thing is a 400 —
   * `top-level directory 'my-test-skill' must match SKILL.md name 'fulong-probe-skill'`.
   * So `zip -r skill.zip market-research/` where `market-research/SKILL.md` declares
   * `name: market-research`. A zip whose ROOT is the skill (SKILL.md at the top) is also
   * accepted. `SKILL.md` must be non-empty and declare both `name` and `description`.
   * 50 MB expanded, zip only (store/deflate), encrypted zips rejected. Entry paths must use `/`: a
   * path containing a backslash is `400 invalid_zip`, which catches archives some Windows tools build.
   *
   * Platform keys on deployments with Project Skill registry support use project scope for a
   * named Project and org scope for the Default Project. Ownership is derived from the key;
   * Default Project org Skills are shared across the Organization. Other scopes return
   * 400 service_api.invalid_body. Work service tokens retain org/personal create scopes.
   * Older deployments may reject Platform registry requests with 404; SDK support alone
   * does not prove deployment availability. On CREATE the public gateway drops the
   * description option: put the description in the zip's frontmatter instead.
   * idempotencyKey is retained as a transport option, not a replay guarantee for Skill uploads.
   * A retry after a successful create can return 409 skill_exists; read back before retrying.
   */
  uploadSkill(
    zip: Blob | ArrayBuffer | Uint8Array,
    opts: { scope: 'project' | 'org' | 'personal'; fileName?: string; description?: string; idempotencyKey?: string },
  ): Promise<SkillRecord>
  /**
   * Publish a new version of an existing skill from a zip. Same zip rules as
   * {@link ZooworkClient.uploadSkill}, plus: the frontmatter `name` must match the target
   * skill's name. Unlike root create, description can override the frontmatter here.
   * Returns a version row (version/state), not a SkillRecord (latest_version/status).
   * Identical content for the same skill is deduplicated by content, not by Idempotency-Key.
   * Platform keys can publish only within their write scope: their own named Project's
   * project Skills, or their Organization's org Skills for a Default Project key. Visible
   * global/personal Skills and a named Project's visible org Skills remain read-only in the
   * registry; writes return 404 service_api.not_found. Requires Project registry deployment support.
   *
   * Agents that installed the skill unpinned follow the new version on their own — the registry
   * bumps their `config_version`; you do not re-`putAgentSkill`.
   */
  uploadSkillVersion(
    skillId: string,
    zip: Blob | ArrayBuffer | Uint8Array,
    opts?: { fileName?: string; description?: string; idempotencyKey?: string },
  ): Promise<SkillVersionRecord>
  /**
   * One page of the visible catalog. With Project registry deployment support, Platform keys
   * see global Skills, their Organization's org Skills, their named Project's project Skills,
   * and eligible personal Skills owned by the key's owner. Visibility does not grant registry
   * write permission. Ownership selectors come from the key. Work service tokens retain their
   * existing catalog behavior. `q` matches name; `page` is 1-based with a page size of 100.
   */
  listSkills(opts?: { scope?: 'project' | 'org' | 'personal' | 'global' | string; q?: string; page?: number }): Promise<SkillRecord[]>
  /**
   * Delete the registry Skill (204), not just one Agent binding. Platform keys require Project
   * registry deployment support and may delete only their own named Project's project Skills
   * or, for a Default Project key, their Organization's org Skills. Other IDs, including visible
   * read-only Skills, return 404 service_api.not_found. Check consumers before deleting a shared
   * org Skill; use deleteAgentSkill to detach only one Agent.
   */
  deleteSkill(skillId: string): Promise<void>

  // ── sessions ──
  //
  // There is no `patchSession`, deliberately. `PATCH /agents/{id}/sessions/{sid}` (shallow
  // metadata replace) returns 405 `{"detail":"Method Not Allowed"}` through the gateway,
  // staging-verified 2026-08-07: the gateway's catch-all registers GET/POST/PUT/DELETE only, so
  // PATCH is not proxied at all. Session metadata is therefore write-once, at createSession.
  /**
   * @beta With Vault fields (`vault_ids`, `isolation` and the optional others): a Session whose Vault
   * MCP servers use the named Vaults' credentials. `idempotencyKey` is required; reuse it to retry a
   * timeout. Omit every Vault field you do not use: one that is present, even `null` or `[]`, makes
   * this a Vault request. The client requires explicit isolation and a nonblank key before sending
   * a Vault request. Store the receipt's `vault_binding.revision`.
   *
   * Beta: needs Vault enabled for your ZooWork account or environment. Until then this rejects with
   * a {@link VaultBetaUnavailableError} (400 `vault.session_fields_unavailable`). Behaviour and
   * fields may change before general availability.
   */
  createSession(agentId: string, input: SessionCreateInput & SessionVaultFields, idempotencyKey: string): Promise<SessionRecord>
  createSession(agentId: string, input: SessionCreateInput & NoVaultFields, idempotencyKey?: string): Promise<SessionRecord>
  getSession(agentId: string, sessionId: string, opts?: { history?: boolean; limit?: number }): Promise<SessionRecord>
  /** Legacy newest-first numeric page lane: 50 per page, `page` is 1-based. */
  listSessions(agentId: string, opts?: { page?: number }): Promise<SessionRecord[]>
  /**
   * Filtered cursor lane. It is separate from {@link listSessions} so existing numeric-page
   * callers keep their contract. Cursors are opaque and valid only with the same filters.
   */
  listSessionPage(agentId: string, opts?: SessionListPageOptions): Promise<SessionListPage>
  /**
   * Stamp `archived_at`. Afterwards writes are `409 session_archived` while reads keep working.
   * Interrupt an in-flight run first, or the archive races it.
   */
  archiveSession(agentId: string, sessionId: string): Promise<{ session_id?: string; archived: boolean }>
  /** Soft delete (204). An in-flight run is cancelled first; transcripts and events survive for audit. */
  deleteSession(agentId: string, sessionId: string): Promise<void>
  /**
   * Read the current model, thinking level, available choices and versions for an update.
   * No active Agent config raises 409 `task_model_unavailable` before a missing Session raises
   * 404 `session_not_found`. A successful read can also return `task_model_unavailable` in
   * `unavailable_reason` when the current model cannot run.
   */
  getSessionModel(agentId: string, sessionId: string): Promise<SessionModel>
  /**
   * Set the model and/or thinking level of ONE Session from its next turn; the Agent and its other
   * Sessions do not change. See {@link SessionModelUpdate} for omitted vs `null`.
   *
   * Optimistic concurrency: `409 task_model_changed` means the selection or the Agent
   * configuration changed since you read it, and nothing was written. The SDK never retries this
   * call. Read again and decide before sending another update. There is no idempotency key, so a
   * retry after a lost response may get this 409 for your own earlier write; compare the re-read
   * state first. A write that changes nothing succeeds without a new `selection_version`.
   *
   * The server validates the body (400 `invalid_request`), checks for active Agent config
   * (409 `task_model_unavailable`), then looks up the Session (404 `session_not_found`).
   * Vault (403 `vault_profile_restricted`) precedes all remaining 409 checks, so an archived
   * Vault Session reads as `session_archived` but raises 403 on update.
   * Writability failures return 409 `session_archived`, `task_model_read_only` or
   * `task_model_subscription_bound`. Version checks follow, then model resolution (400
   * `invalid_request` for an unknown model, 409 `task_model_unavailable` for an unavailable
   * model). A thinking level alone while following an `auto` Agent also raises 400
   * `invalid_request`: supply a model with the level.
   */
  updateSessionModel(agentId: string, sessionId: string, update: SessionModelUpdate): Promise<SessionModel>
  /**
   * 202; `user.interrupt` with no in-flight run returns `accepted:false` — not an error.
   * Accepted events come back as full event objects (with `seq`) where the server supports the
   * unified history; give each event an `idempotency_key` to make timeout retries safe.
   */
  postEvents(agentId: string, sessionId: string, events: OutboundEvent[]): Promise<{ events: PostEventReceipt[] }>
  /**
   * ONE page of durable events — the unified history, which includes your own inputs
   * (`user.message`, …) alongside engine events. `limit` defaults to 100 and is capped at 500;
   * the page's pagination fields are dropped, so use {@link ZooworkClient.listAllEvents}, or
   * {@link ZooworkClient.listEventsPage} to page by hand.
   */
  listEvents(agentId: string, sessionId: string, opts?: ListEventsOptions & EventCursorPosition): Promise<SessionEvent[]>
  /**
   * @deprecated `after` reads the engine-only lane, whose numbering differs from the unified
   * `seq` and which omits your inputs. Use `cursor`; see {@link LegacyEventPosition}.
   */
  listEvents(agentId: string, sessionId: string, opts: ListEventsOptions & LegacyEventPosition): Promise<SessionEvent[]>
  /**
   * The page-returning primitive under `listEvents`: same options, plus the page's `hasMore`
   * and `nextCursor` (absent on servers without cursor pagination). Feed `nextCursor` back as
   * `cursor` to page by hand. Listed events carry no per-event `cursor`; resume from
   * `nextCursor`, not from an event's `seq`.
   */
  listEventsPage(agentId: string, sessionId: string, opts?: ListEventsOptions & EventCursorPosition): Promise<SessionEventPage>
  /**
   * @deprecated `after` reads the engine-only lane, whose numbering differs from the unified
   * `seq` and which omits your inputs. Use `cursor`; see {@link LegacyEventPosition}.
   */
  listEventsPage(agentId: string, sessionId: string, opts: ListEventsOptions & LegacyEventPosition): Promise<SessionEventPage>
  /**
   * Every durable event: follows the server's `next_cursor` until `has_more` is false, and
   * falls back to walking `after` against servers without cursor pagination (that walk stops
   * when a page fails to advance, so a server that ignored `after` cannot spin it forever).
   *
   * Pass `cursor` (a saved `nextCursor` or streamed event `cursor`) to start after that
   * position; a walk that starts from a cursor never falls back to `after`. `pageSize` is the
   * per-request `limit` (default and maximum 500). Events come back in ascending `seq`,
   * deduplicated across page boundaries.
   */
  listAllEvents(agentId: string, sessionId: string, opts?: ListAllEventsOptions & EventCursorPosition): Promise<SessionEvent[]>
  /**
   * @deprecated `after` forces the engine-only lane, whose numbering differs from the unified
   * `seq` and which omits your inputs. Use `cursor`; see {@link LegacyEventPosition}.
   */
  listAllEvents(agentId: string, sessionId: string, opts: ListAllEventsOptions & LegacyEventPosition): Promise<SessionEvent[]>
  /**
   * Durable event stream with server-side resume.
   *
   * The stream is SESSION-scoped and unbounded: it does NOT close when a turn ends, and the
   * server closes it on idle. Detect turn end with `isRunFinished`, and resume by passing the
   * last event's `cursor`. `chat.delta` preview frames are skipped — they are snapshot-replace
   * frames on a separate Redis-only lane, not durable events.
   */
  streamEvents(agentId: string, sessionId: string, opts?: StreamEventsOptions & EventCursorPosition): AsyncGenerator<SessionEvent>
  /**
   * @deprecated `after` resumes the engine-only lane, whose numbering differs from the unified
   * `seq` and which omits your inputs. Use `cursor`; see {@link LegacyEventPosition}.
   */
  streamEvents(agentId: string, sessionId: string, opts: StreamEventsOptions & LegacyEventPosition): AsyncGenerator<SessionEvent>

  // ── application-executed custom tools ──
  /** Pending calls only. Any other status is rejected by the API. */
  listCustomToolCalls(agentId: string, opts?: { status?: 'pending'; sessionId?: string }): Promise<CustomToolCallRecord[]>
  /**
   * Return one call's result. A pending call answers 202/signaled:true but stays pending until
   * the paused run consumes it; an already-terminal call answers 200/signaled:false.
   */
  resolveCustomToolCall(
    agentId: string,
    callId: string,
    input: {
      content: CustomToolResultContent[]
      isError?: boolean
      endTurn?: boolean
      resolvedBy?: string
      is_error?: boolean
      resolved_by?: string
    },
  ): Promise<CustomToolCallRecord>

  // ── approvals ──
  /**
   * Tool calls parked on a human decision. `status` may ONLY be omitted or `'pending'` —
   * staging-verified 2026-08-07; any other value is rejected, so there is no way to list
   * resolved ones.
   *
   * Approvals are a REST resource here, not an interchangeable user.tool_confirmation
   * payload. A deployment without approval support can return 501 not_configured.
   * The response contract is source-reviewed; end-to-end approval and turn-budget behavior
   * need separate verification on the deployment you use.
   */
  listApprovals(agentId: string, opts?: { status?: 'pending'; sessionId?: string }): Promise<ApprovalRecord[]>
  /** Resolve one approval. `decision` is exactly one of allow-once / allow-always / deny. */
  resolveApproval(
    agentId: string,
    approvalId: string,
    input: { decision: ApprovalDecision; resolvedBy?: string },
  ): Promise<ApprovalRecord>

  // ── artifacts ──
  //
  // Every artifact route DEMANDS `owner_uid` + `org_id` query selectors — the engine answers
  // `400 ownership_required` without them, and the gateway does NOT inject them here (it does
  // only on `GET /agents`). The SDK derives both from the agent's own projection
  // (`getAgent().ownership`) and caches them per agent for the client's lifetime, so the first
  // artifact call on an agent costs one extra GET. Staging-verified 2026-08-14.
  /**
   * Files the Agent added to its Artifact library with `deliver_files` (`artifact_publish`
   * on legacy deployments). Read `has_more` for pagination. `limit` defaults to 50, capped at
   * 100. Filter by `sessionId`, `sourcePath`, or `createdBefore` (ISO timestamp).
   */
  listArtifacts(
    agentId: string,
    opts?: { page?: number; limit?: number; sessionId?: string; sourcePath?: string; createdBefore?: string },
  ): Promise<ArtifactPage>
  /** One artifact row. A foreign or unknown id is 404 (hidden, not 403). */
  getArtifact(agentId: string, artifactId: string): Promise<ArtifactRecord>
  /**
   * Mint a fresh access URL for a `ready` artifact: `{artifact_id, url}`. A row that never
   * finalized is `409 artifact_not_ready`. The colon in `:download` goes RAW on the wire —
   * this family matches the literal colon, unlike the environments family's `%3A`.
   */
  downloadArtifact(agentId: string, artifactId: string): Promise<{ artifact_id?: string; url?: string }>
  /**
   * Delete one artifact; the 200 body is the row as the engine leaves it. Not yet exercised
   * against staging — doing so needs an artifact a real turn published first.
   */
  deleteArtifact(agentId: string, artifactId: string): Promise<ArtifactRecord>

  // ── conversation attachments ──

  /**
   * Read an authorized conversation attachment. The SDK uses the download URL when available
   * and reads from the API on `409 attachment_stream_required`.
   *
   * Pass `conversation_attachment_id` from `getRunOutput`. If it is absent, use the Artifact
   * library for an `art_…` ID. Use an event-derived ID (`attachment.created` ID plus `:0`) only
   * for attachments visible to the receiving Session. Events with a delivery intent of
   * `session_result` or `none` are unavailable through the attachment routes.
   */
  readConversationAttachment(agentId: string, sessionId: string, attachmentId: string): Promise<Uint8Array>
  /**
   * Like `readConversationAttachment`, but returns the response body as a stream, so a large
   * file does not have to fit in memory. Consume or cancel the stream.
   */
  streamConversationAttachment(
    agentId: string,
    sessionId: string,
    attachmentId: string,
  ): Promise<ReadableStream<Uint8Array>>
  /**
   * Get a download URL for one conversation attachment. Anyone holding the valid URL can
   * read the file. Fetch it without the API key and keep it out of logs.
   * There is no URL for a Session created with `isolation: "session"`, or for a file delivered
   * only to its Session: this throws a 409 `ZooworkError` with `type`
   * `attachment_stream_required`. Use `readConversationAttachment` or
   * `streamConversationAttachment` there. See `readConversationAttachment` for selecting the ID.
   */
  getConversationAttachmentUrl(
    agentId: string,
    sessionId: string,
    attachmentId: string,
  ): Promise<ConversationAttachmentUrl>

  // ── automation: schedules, wake (deprecated) ──
  listSchedules(agentId: string): Promise<ScheduleRecord[]>
  /**
   * 201 with a create receipt carrying only `schedule_name`
   * (`cron/{computer_id}/{agent_id}/{schedule_id}`) — not the definition. Read it back with
   * `getSchedule` if you need the stored shape.
   *
   * Schedules outlive their agent: `stopAgent`/`deleteAgent` do not remove them. List and
   * delete them yourself before deleting an agent. Re-creating an existing `schedule_id` with a
   * different definition is a 409; an identical retry is accepted.
   */
  createSchedule(agentId: string, input: ScheduleInput, idempotencyKey?: string): Promise<ScheduleRecord>
  /** Note the camelCase body (`scheduleId`/`computerId`/`agentId`) — create answered in snake_case. */
  getSchedule(agentId: string, scheduleId: string): Promise<ScheduleRecord>
  /**
   * Update the definition.
   *
   * A `getSchedule()` result is NOT a legal PUT body, and this is the method where that costs
   * you. Six of its fields are refused or ignored on the way back in:
   * `execution` / `originMetadata` / `contextSnapshot` / `creatorPrincipalRef` are
   * `400 execution, originMetadata, creatorPrincipalRef, and contextSnapshot are server-derived`,
   * `sessionTarget` is `400 sessionTarget is immutable`, and `scheduleSpec` — the only place a
   * read puts the cadence — is accepted and then SILENTLY IGNORED. The type refuses all six at
   * compile time and the SDK strips them before sending, so the obvious JavaScript round trip
   * (read, tweak, write) both succeeds and preserves the schedule. Staging-verified 2026-08-07.
   *
   * TO CHANGE THE CADENCE, send `schedule: { kind: 'cron', expr, tz }` — the INPUT vocabulary.
   * Echoing back the `scheduleSpec` you just read leaves the old expression in place while every
   * other field in the same body applies. That is the nastiest failure on this route, because it
   * answers 200.
   *
   * PUT and DELETE carry no cross-timeout idempotency guarantee; after a timeout, reconcile by
   * listing and reading runs rather than blind-retrying.
   */
  updateSchedule(agentId: string, scheduleId: string, update: ScheduleUpdate): Promise<ScheduleRecord>
  deleteSchedule(agentId: string, scheduleId: string): Promise<void>
  /** Fire it once, now, out of band. Does not disturb the cadence. */
  triggerSchedule(agentId: string, scheduleId: string): Promise<{ schedule_name?: string; triggered: boolean }>
  /** Past fires, newest first. `limit` defaults to 20 and is capped at 100. */
  listScheduleRuns(agentId: string, scheduleId: string, opts?: { limit?: number }): Promise<ScheduleRun[]>
  /**
   * Push a reminder into the agent's heartbeat queue.
   *
   * @deprecated The API removed agent heartbeats and `POST /v1/agents/{id}/wake`
   * (SerendipityOneInc/zooclaw-engine#3268); this call fails with HTTP 404. To run an existing
   * schedule immediately, use `triggerSchedule(agentId, scheduleId)`. To run a prompt once at a
   * given time, use `createSchedule` with a one-shot `schedule: { kind: 'at', at: '<ISO instant>' }`.
   * The method stays until the next major version.
   */
  wake(agentId: string, input: { text: string; mode?: 'now' | 'next-heartbeat'; deliverToUser?: boolean }): Promise<WakeResult>

  // ── exec ──
  /**
   * Run a command in the agent's sandbox. `args` is argv, not a shell string — use
   * `['bash', '-lc', 'pwd']` for shell semantics.
   *
   * A NON-ZERO EXIT IS STILL HTTP 200. This promise resolves; check `exit_code`. It does not
   * reject on a failed command, only on a failed call.
   *
   * cwd is fixed to `/workspace`. Requires an agent-scope sandbox and a rendered config:
   * a session-scope agent is `409 exec_requires_agent_scope`, an unrendered one is
   * `409 exec_config_not_ready`, and a deployment with no sandbox backend is
   * `501 not_configured`. Default timeout 300s; stdout and stderr are each capped at 200,000
   * characters. This is an operations side door — it bypasses nothing, because it is not the
   * agent's tool path.
   */
  exec(agentId: string, args: string[]): Promise<ExecResult>

  /**
   * Copy a file into the agent's sandbox so the Agent can read it by path.
   *
   * `path` is absolute, or relative to `/workspace`; parent directories are created. A string is
   * written as UTF-8.
   *
   * Inside `/workspace` the bytes go to file storage through a signed URL, which never sees the
   * API key, and the sandbox downloads them and checks their SHA-256 before they replace an
   * existing file. Files are limited to 256 MiB. A path containing `..`, and a target that is a
   * symlink or a directory, are rejected. An existing file keeps its permissions and is left
   * untouched when the content is already the same. Whether or not the upload succeeds, the SDK
   * then tries to delete the temporary stored copy. A failed delete does not change the upload's
   * outcome, and the copy may stay in the project.
   *
   * An absolute path outside `/workspace` is written through {@link ZooworkClient.exec} instead,
   * about 72 KB per call, so that suits files up to a few megabytes.
   *
   * Both need an agent-scope sandbox and a rendered config, as exec does.
   *
   * Rejects with `ZooworkError` when a request is refused, and with `Error` when the bytes cannot
   * be sent to storage or, outside `/workspace`, when a sandbox command exits non-zero. If the
   * connection is lost during the last step the file may already be in place; check the target
   * before uploading again.
   */
  uploadFile(agentId: string, path: string, content: Blob | ArrayBuffer | Uint8Array | string): Promise<UploadFileResult>

  // ── environments ──
  /**
   * Environments visible to your org, 1-based `page`. Note that the platform DEFAULT
   * Environment — the one a fresh agent is pinned to — is not in here and is not fetchable: the
   * gateway forces an org selector and the default belongs to no org.
   */
  listEnvironments(opts?: { page?: number }): Promise<EnvironmentRecord[]>
  /** 404 for any Environment outside your org, including the platform default. */
  getEnvironment(environmentId: string): Promise<EnvironmentRecord>
  /**
   * Create an Environment (and its first version). Give it a stable `idempotencyKey`.
   *
   * `resource.config` takes exactly four keys — packages / files / build / networking — and
   * anything else is `400 invalid_environment_config`. Building is asynchronous: poll
   * getEnvironmentVersion with a deadline before pinning it on an agent. Handle failed and
   * partial_ready explicitly; selected-class readiness is different from aggregate readiness.
   * The field is status, not state. A loop without a timeout can otherwise wait forever.
   */
  createEnvironment(
    input: { resource: EnvironmentResource; ownership: Ownership },
    idempotencyKey?: string,
  ): Promise<EnvironmentRecord>
  /**
   * Archive an Environment.
   *
   * THE COLON MUST BE PERCENT-ENCODED. The route is `POST /environments/{id}:archive`, and a
   * raw `:` makes the engine miss the route and answer 404 — verified twice on 2026-08-07. The
   * SDK sends `%3A` for you; this is the whole reason this method exists rather than you
   * building the path.
   */
  archiveEnvironment(environmentId: string): Promise<EnvironmentRecord>
  /**
   * Add a new immutable configuration version to an existing Environment. This is NOT the
   * separate operation that retries an existing failed version; the SDK does not wrap retry.
   *
   * The route is reachable, but the request body was not exercised against staging on
   * 2026-08-07 — the SDK sends `{ resource: { config } }`, mirroring create.
   */
  createEnvironmentVersion(
    environmentId: string,
    config: EnvironmentConfig,
    idempotencyKey?: string,
  ): Promise<EnvironmentVersionRecord>
  /** Read aggregate build state, or one resource class. Source-reviewed selector; use bounded polling. */
  getEnvironmentVersion(
    environmentId: string,
    version: number,
    opts?: { resourceClass?: 'starter' | 'pro' | 'ultra' },
  ): Promise<EnvironmentVersionRecord>
}

/**
 * Create a client.
 *
 * ```ts
 * const zc = createZooworkClient({ apiKey: 'zwp_live_...' })
 * const zc = createZooworkClient()            // reads ZOOWORK_API_KEY
 * ```
 *
 * Resolution order for both settings is the same: explicit argument, then environment
 * variable, then (for `baseUrl` only) the built-in default.
 *
 * @throws if no API key can be resolved — a missing key is a setup mistake worth failing
 *         loudly at construction rather than as a 401 on the first call.
 */
export function createZooworkClient(cfg: ZooworkConfig = {}): ZooworkClient {
  const doFetch = cfg.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init))
  const base = stripTrailingSlashes(cfg.baseUrl ?? readEnv('ZOOWORK_BASE_URL') ?? DEFAULT_BASE_URL)

  const auth: ZooworkAuth | undefined =
    cfg.auth ??
    (cfg.apiKey !== undefined
      ? { apiKey: cfg.apiKey }
      : (() => {
          const fromEnv = readEnv('ZOOWORK_API_KEY')
          return fromEnv ? { apiKey: fromEnv } : undefined
        })())

  if (!auth) {
    throw new Error(
      'No ZooWork API key. Pass createZooworkClient({ apiKey }) or set ZOOWORK_API_KEY. ' +
        'Create a Project API key at https://platform.zoowork.ai.',
    )
  }
  const bearer = 'serviceToken' in auth ? auth.serviceToken : auth.apiKey

  /**
   * TWO error envelopes, one ZooworkError shape, for every helper below — the unpacking (and
   * why both vocabularies exist) lives in module-level {@link httpError}. The codes stay
   * verbatim (`not_found` vs `service_api.not_found`) — inventing a shared vocabulary would be
   * this SDK guessing, which is what it exists not to do.
   */
  const readResponse = async <T>(res: Response, path: string): Promise<T> => {
    const text = await res.text()
    if (!res.ok) throw httpError(res, text)
    if (!text) return {} as T
    try {
      return JSON.parse(text) as T
    } catch {
      throw new ZooworkError(res.status, `non-JSON response: ${path}`, undefined, responseForensics(res, text))
    }
  }

  /**
   * `signal` is forwarded to `fetch`, so a request can be cancelled WHILE IT IS IN FLIGHT.
   * That matters because neither Node's `fetch` nor the Workers one has a default timeout:
   * a gateway that accepts the connection and then stalls hangs the promise forever unless
   * somebody hands it a signal. See `waitUntilRunning`, which bounds every poll with one.
   */
  const json = async <T>(
    path: string,
    init: { method?: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal } = {},
  ): Promise<T> => {
    const headers: Record<string, string> = { ...init.headers, Authorization: `Bearer ${bearer}` }
    if (init.body && !('Content-Type' in headers)) headers['Content-Type'] = 'application/json'
    const res = await doFetch(`${base}${path}`, {
      method: init.method,
      body: init.body,
      headers,
      ...(init.signal ? { signal: init.signal } : {}),
    })
    return readResponse<T>(res, path)
  }

  /**
   * Multipart sibling of `json()`: same auth, same error envelope, but the body is a `FormData`
   * and the SDK deliberately does NOT set `Content-Type`. The runtime has to set it, because
   * only the runtime knows the boundary it generated — hand-writing
   * `multipart/form-data` yourself produces a body the server cannot parse.
   */
  const multipart = async <T>(path: string, form: FormData, init: { method?: string; headers?: Record<string, string> } = {}): Promise<T> => {
    const headers: Record<string, string> = { ...init.headers, Authorization: `Bearer ${bearer}` }
    const res = await doFetch(`${base}${path}`, { method: init.method ?? 'POST', body: form, headers })
    return readResponse<T>(res, path)
  }

  const agents = (id: string): string => `/agents/${encodeURIComponent(id)}`
  const sessions = (id: string): string => `${agents(id)}/sessions`
  const schedules = (id: string): string => `${agents(id)}/schedules`
  const environments = (id: string): string => `/environments/${encodeURIComponent(id)}`
  const query = (params: Record<string, string | number | undefined>): string => {
    const q = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v))
    const qs = q.toString()
    return qs ? `?${qs}` : ''
  }

  /**
   * A zip from any of the three shapes callers actually hold. `Blob` exists in every runtime we
   * target, so it is the one currency `FormData` always accepts.
   *
   * The cast is a typings artefact, not a runtime risk: lib.dom narrows `BlobPart`'s view branch
   * to `ArrayBufferView<ArrayBuffer>`, which excludes a plain `Uint8Array` (whose buffer is
   * `ArrayBufferLike`) — i.e. exactly what `fs.readFile` hands you.
   */
  const zipBlob = (zip: Blob | ArrayBuffer | Uint8Array): Blob =>
    zip instanceof Blob ? zip : new Blob([zip as BlobPart], { type: 'application/zip' })

  const skillForm = (zip: Blob | ArrayBuffer | Uint8Array, opts: { fileName?: string; description?: string }): FormData => {
    const form = new FormData()
    // `files[]` is the field name the Skills API expects — it is isomorphic to the Claude
    // Skills API, and exactly one zip goes in it.
    form.append('files[]', zipBlob(zip), opts.fileName ?? 'skill.zip')
    if (opts.description !== undefined) form.append('description', opts.description)
    return form
  }

  /** Interruptible sleep, so an aborted wait does not linger for the rest of its interval. */
  const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      // Check first: `addEventListener('abort')` never fires on an ALREADY-aborted signal, so
      // without this an abort that landed during the preceding request would sleep the whole
      // interval before anyone noticed it.
      if (signal?.aborted) {
        resolve()
        return
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      timer = setTimeout(done, ms)
      signal?.addEventListener('abort', done, { once: true })
    })

  /**
   * `owner_uid` + `org_id` for the artifacts family, derived once per agent from its own
   * projection. The engine requires both selectors on every artifact route and re-checks them
   * against the agent's ownership; the gateway forwards the caller's query verbatim there
   * (it injects selectors only on `GET /agents`), so the SDK has to supply them — and the
   * projection's `ownership` is the one source a key-holder always has. Ownership is
   * immutable for the life of an agent, so the cache never needs invalidating.
   */
  const ownershipByAgent = new Map<string, Pick<Ownership, 'owner_uid' | 'org_id'>>()
  const artifactSelectors = async (agentId: string): Promise<Pick<Ownership, 'owner_uid' | 'org_id'>> => {
    const hit = ownershipByAgent.get(agentId)
    if (hit) return hit
    const projection = await json<AgentRecord>(agents(agentId))
    const own = projection.ownership
    if (!own?.owner_uid || !own.org_id) {
      throw new ZooworkError(
        500,
        `agent ${agentId} projection carries no ownership — cannot derive the owner_uid/org_id ` +
          'selectors the file and artifact routes require',
        'ownership_unavailable',
      )
    }
    const sel = { owner_uid: own.owner_uid, org_id: own.org_id }
    ownershipByAgent.set(agentId, sel)
    return sel
  }

  const bytes = async (path: string): Promise<Uint8Array> => {
    const res = await doFetch(`${base}${path}`, { headers: { Authorization: `Bearer ${bearer}` } })
    if (!res.ok) throw httpError(res, await res.text())
    return new Uint8Array(await res.arrayBuffer())
  }

  /** The body of a successful response; a failed one becomes the usual `ZooworkError`. */
  const responseBody = async (res: Response): Promise<ReadableStream<Uint8Array>> => {
    if (!res.ok) throw httpError(res, await res.text())
    return res.body ?? new ReadableStream({ start: controller => controller.close() })
  }

  const attachmentPath = (agentId: string, sessionId: string, attachmentId: string): string =>
    `${agents(agentId)}/conversations/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`

  const conversationAttachmentUrl = async (
    agentId: string,
    sessionId: string,
    attachmentId: string,
  ): Promise<ConversationAttachmentUrl> => {
    const data = await json<ConversationAttachmentUrl>(`${attachmentPath(agentId, sessionId, attachmentId)}/download`)
    if (typeof data?.url !== 'string' || !data.url) {
      throw new ZooworkError(502, 'attachment download response carries no url', 'attachment_url_missing')
    }
    return data
  }

  const streamConversationAttachment = async (
    agentId: string,
    sessionId: string,
    attachmentId: string,
  ): Promise<ReadableStream<Uint8Array>> => {
    let url: string
    try {
      url = (await conversationAttachmentUrl(agentId, sessionId, attachmentId)).url
    } catch (error) {
      if (!(error instanceof ZooworkError && error.status === 409 && error.type === 'attachment_stream_required')) {
        throw error
      }
      const path = `${attachmentPath(agentId, sessionId, attachmentId)}/content`
      return responseBody(await doFetch(`${base}${path}`, { headers: { Authorization: `Bearer ${bearer}` } }))
    }
    // The signed URL carries its own authorization. Keep the API key on the API requests.
    return responseBody(await doFetch(url))
  }

  const exec = (agentId: string, args: string[]): Promise<ExecResult> =>
    json(`${agents(agentId)}/exec`, { method: 'POST', body: JSON.stringify({ args }) })

  /**
   * Linux caps one argv string at 128 KiB. 72,000 bytes is 96,000 base64 characters, which
   * leaves room under that cap and is a multiple of 3, so every chunk decodes on its own.
   */
  const UPLOAD_CHUNK_BYTES = 72_000

  /** For absolute paths outside `/workspace`, which the Files import does not write to. */
  const uploadThroughExec = async (
    agentId: string,
    path: string,
    data: Uint8Array,
    sha256: string,
  ): Promise<UploadFileResult> => {
    // `bash -c SCRIPT NAME ARG…`: values arrive as "$1", "$2", … and are never parsed as shell.
    const sh = async (script: string, ...args: string[]): Promise<ExecResult> => {
      const res = await exec(agentId, ['bash', '-c', script, 'upload', ...args])
      if (res.exit_code !== 0) {
        throw new Error(`uploadFile: sandbox command exited ${res.exit_code}: ${res.stderr.trim().slice(0, 500)}`)
      }
      return res
    }

    const partial = `${path}.upload-${crypto.randomUUID()}`
    try {
      await sh('mkdir -p "$(dirname "$1")" && : > "$1"', partial)
      for (let offset = 0; offset < data.length; offset += UPLOAD_CHUNK_BYTES) {
        let binary = ''
        for (const byte of data.subarray(offset, offset + UPLOAD_CHUNK_BYTES)) binary += String.fromCharCode(byte)
        await sh('printf %s "$2" | base64 -d >> "$1"', partial, btoa(binary))
      }
      const moved = await sh(
        'actual=$(sha256sum "$1" | cut -d" " -f1); '
        + 'if [ "$actual" != "$3" ]; then echo "checksum mismatch: got $actual" >&2; exit 3; fi; '
        + 'mv -f "$1" "$2" && realpath "$2"',
        partial, path, sha256,
      )
      return { path: moved.stdout.trim(), size: data.length, sha256 }
    } catch (error) {
      // Best effort: the original failure is what the caller needs to see.
      await exec(agentId, ['rm', '-f', partial]).catch(() => undefined)
      throw error
    }
  }

  /**
   * PUT the bytes to the signed URL. The URL is its own authorization: the API key stays off this
   * request, and neither the URL nor the storage reply (which can echo parts of it) reaches an error.
   *
   * The body is a Blob of small slices because Node's fetch limits the wait for response headers to
   * 300 seconds, and does not refresh that timer while one whole buffer is being written. Slices let
   * it refresh as the body is written, and a Blob keeps the Content-Length that the URL signs.
   */
  const putToStorage = async (upload: { url: string; headers: Record<string, string> }, data: Uint8Array): Promise<void> => {
    const slices: BlobPart[] = []
    for (let offset = 0; offset < data.length; offset += 65_536) slices.push(data.subarray(offset, offset + 65_536) as BlobPart)
    let res: Response
    try {
      res = await doFetch(upload.url, { method: 'PUT', headers: upload.headers, body: new Blob(slices) })
    } catch (error) {
      const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code
      throw new Error(`uploadFile: could not send the file to storage${typeof code === 'string' ? ` (${code})` : ''}`)
    }
    // The status is already known, and a read error could quote the URL.
    const text = await res.text().catch(() => '')
    if (res.ok) return
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1]
    throw new ZooworkError(res.status, `uploadFile: storage answered HTTP ${res.status}${code ? ` ${code}` : ''}`, code)
  }

  const uploadThroughFiles = async (
    agentId: string,
    path: string,
    data: Uint8Array,
    sha256: string,
  ): Promise<UploadFileResult> => {
    const file = await json<{ file_id: string; upload: { url: string; headers: Record<string, string> } }>('/files', {
      method: 'POST',
      body: JSON.stringify({ filename: 'upload.bin', size: data.length, sha256 }),
    })
    const filePath = `/files/${encodeURIComponent(file.file_id)}`
    try {
      await putToStorage(file.upload, data)
      await json(`${filePath}%3Acomplete`, { method: 'POST' })
      const written = await json<UploadFileResult>(`${agents(agentId)}/files%3Aimport`, {
        method: 'POST',
        body: JSON.stringify({ file_id: file.file_id, path }),
      })
      return { path: written.path, size: written.size, sha256: written.sha256 }
    } finally {
      // Best effort: the caller needs the upload's own outcome, not the cleanup's.
      await json(`${filePath}/delete`, { method: 'POST', signal: AbortSignal.timeout(5_000) }).catch(() => undefined)
    }
  }

  const uploadFile = async (
    agentId: string,
    path: string,
    content: Blob | ArrayBuffer | Uint8Array | string,
  ): Promise<UploadFileResult> => {
    if (path === '') throw new Error('uploadFile: path is required')
    const data =
      typeof content === 'string' ? new TextEncoder().encode(content)
      : content instanceof Blob ? new Uint8Array(await content.arrayBuffer())
      : content instanceof ArrayBuffer ? new Uint8Array(content)
      : content
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource))
    const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')

    // No other path clean-up here: the server decides what `..`, `.` and symlinks mean.
    const target = path.startsWith('/') ? path : `/workspace/${path}`
    return target.startsWith('/workspace/')
      ? uploadThroughFiles(agentId, target, data, sha256)
      : uploadThroughExec(agentId, target, data, sha256)
  }

  // Both public overloads share this implementation; the deprecated `after` one only differs in
  // which lane the server reads.
  const listEventsPage = async (
    agentId: string,
    sessionId: string,
    opts: ListEventsOptions & AnyEventPosition = {},
  ): Promise<SessionEventPage> => {
    const data = await json<{ events?: unknown[]; has_more?: boolean; next_cursor?: string | null }>(
      `${sessions(agentId)}/${encodeURIComponent(sessionId)}/events${query({
        after: opts.after,
        cursor: opts.cursor,
        types: opts.types?.length ? opts.types.join(',') : undefined,
        limit: opts.limit,
      })}`,
    )
    return {
      events: (data.events ?? []).map((e) => normalizeEvent(e)),
      ...(data.has_more !== undefined ? { hasMore: data.has_more } : {}),
      ...(data.next_cursor !== undefined ? { nextCursor: data.next_cursor } : {}),
    }
  }

  const client: ZooworkClient = {
    apps: createAppsApi(json, query, buildWriteHeaders),
    mcpServers: createMcpServersApi(json, query),
    ...createDeveloperApi(json, bytes, artifactSelectors),
    ...createVaultApi(json, vaultFailure, { query, sessions }),
    listModels: async () => {
      const data = await json<ModelInfo[] | { models?: ModelInfo[] }>('/models')
      return Array.isArray(data) ? data : (data.models ?? [])
    },

    createAgent: (input, idempotencyKey) => {
      // Runtime strip, not just type-level: `warm` races the platform credential seeding
      // (sandbox born without creds, never heals — zooclaw-engine#791), and the BOOTSTRAP
      // interview is never what an API caller wants. JS callers bypass the types, so both
      // are enforced here.
      const { warm: _warm, onboarding: _onboarding, ...resource } =
        input.resource as AgentResource & { warm?: unknown; onboarding?: unknown }
      return json('/agents', {
        method: 'POST',
        body: JSON.stringify({
          resource: { ...resource, onboarding: false },
          ...(input.ownership ? { ownership: input.ownership } : {}),
        }),
        ...(idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : {}),
      })
    },
    createBuildAgent: async ({ name, intent, model }, idempotencyKey) =>
      json('/agents', {
        method: 'POST',
        headers: buildWriteHeaders(idempotencyKey),
        body: JSON.stringify({ mode: 'build', name, intent, model }),
      }),
    getBuild: (agentId) => json(`${agents(agentId)}/build`),
    openBuildSession: (agentId) => json(`${agents(agentId)}/build-session`, { method: 'POST' }),
    getBuildRun: (agentId, runId) =>
      json(`${agents(agentId)}/build-session/runs/${encodeURIComponent(runId)}`),
    retryBuildApply: async (agentId, idempotencyKey, options) => {
      const confirmRebuild = options?.confirm_rebuild
      if (confirmRebuild !== undefined && typeof confirmRebuild !== 'boolean') {
        throw new TypeError('confirm_rebuild must be a boolean')
      }
      return json(`${agents(agentId)}/build/apply`, {
        method: 'POST',
        headers: buildWriteHeaders(idempotencyKey),
        ...(confirmRebuild && {
          body: JSON.stringify({
            confirm_rebuild: true,
            expected_revision_id: options?.expected_revision_id,
            expected_config_version: options?.expected_config_version,
          }),
        }),
      })
    },
    publishBuild: (agentId, { revision_id, expected_shared_revision_id }) =>
      json(`${agents(agentId)}/build/publish`, {
        method: 'POST', body: JSON.stringify({ revision_id, expected_shared_revision_id }),
      }),
    createShareLink: (agentId, idempotencyKey) =>
      json(`${agents(agentId)}/share-links`, { method: 'POST', headers: buildWriteHeaders(idempotencyKey) }),
    listShareLinks: (agentId) => json(`${agents(agentId)}/share-links`),
    revokeShareLink: async (agentId, shareId) => {
      await json(`${agents(agentId)}/share-links/${encodeURIComponent(shareId)}/revoke`, { method: 'POST' })
    },
    previewInstall: (token) =>
      json('/agent-installs/preview', { headers: { 'X-Agent-Install-Token': token } }),
    installSharedAgent: (token, expectedSourceRevisionId, idempotencyKey) =>
      json('/agent-installs', {
        method: 'POST',
        headers: { ...buildWriteHeaders(idempotencyKey), 'X-Agent-Install-Token': token },
        body: JSON.stringify({ expected_source_revision_id: expectedSourceRevisionId }),
      }),
    listInstalledAgents: ({ update_available, cursor, limit } = {}) =>
      json(`/agent-installs${query({
        update_available: update_available === undefined ? undefined : String(update_available),
        cursor, limit,
      })}`),
    updateInstalledAgent: async (agentId, input, idempotencyKey) => {
      const { target_source_revision_id, expected_local_revision_id, confirm_rebuild, expected_config_version } = input
      if (confirm_rebuild !== undefined && typeof confirm_rebuild !== 'boolean') {
        throw new TypeError('confirm_rebuild must be a boolean')
      }
      return json(`${agents(agentId)}/build/update`, {
        method: 'POST',
        headers: buildWriteHeaders(idempotencyKey),
        body: JSON.stringify({
          target_source_revision_id,
          expected_local_revision_id,
          ...(confirm_rebuild && { confirm_rebuild: true, expected_config_version }),
        }),
      })
    },
    getUpdateStatus: (agentId) => json(`${agents(agentId)}/build/update-status`),
    listRevisions: (agentId) => json(`${agents(agentId)}/revisions`),
    getRevisionDiff: (agentId, revisionId) =>
      json(`${agents(agentId)}/revisions/${encodeURIComponent(revisionId)}/diff`),
    listAgents: (opts = {}) => {
      // Capture the filters once so caller mutations cannot change the scope mid-walk.
      const labels = { ...opts.labels }
      const fetchPage = async (pageNumber?: number): Promise<AgentPage> => {
        if (pageNumber !== undefined && (!Number.isSafeInteger(pageNumber) || pageNumber < 1)) {
          throw new RangeError('Agent list page must be a positive safe integer')
        }
        const params: Record<string, string | number | undefined> = { page: pageNumber }
        for (const [k, v] of Object.entries(labels)) params[`label.${k}`] = v
        const body = await json<{ agents: AgentRecord[]; page: number; page_size: number; total: number }>(
          `/agents${query(params)}`,
        )
        // Missing metadata must not silently turn a partial result into the last page.
        // Check advancement too, so a server ignoring page cannot cause an endless walk.
        if (!body || !Array.isArray(body.agents) || body.page !== (pageNumber ?? 1)
          || !Number.isSafeInteger(body.page_size) || body.page_size < 1
          || !Number.isSafeInteger(body.total) || body.total < 0) {
          throw new Error('Invalid agent list pagination: expected agents, page, page_size, and total for the requested page')
        }
        const nextPage = body.page < Math.ceil(body.total / body.page_size) ? body.page + 1 : null
        const result: AgentPage = {
          data: body.agents,
          page: body.page,
          page_size: body.page_size,
          total: body.total,
          next_page: nextPage,
          hasNextPage: () => nextPage !== null,
          getNextPage: async () => {
            if (nextPage === null) throw new Error('No next page')
            return fetchPage(nextPage)
          },
          async *iterPages() {
            let page: AgentPage = result
            while (true) {
              yield page
              if (!page.hasNextPage()) return
              page = await page.getNextPage()
            }
          },
          async *[Symbol.asyncIterator]() {
            for await (const page of result.iterPages()) yield* page.data
          },
        }
        return result
      }
      const request = fetchPage(opts.page)
      return Object.assign(request, {
        async *[Symbol.asyncIterator]() { yield* await request },
      })
    },
    getAgent: (agentId) => json(agents(agentId)),
    updateAgent: (agentId, sections) => json(agents(agentId), { method: 'PUT', body: JSON.stringify(sections) }),
    deleteAgent: async (agentId) => {
      await json(agents(agentId), { method: 'DELETE' })
    },
    startAgent: async (agentId) => {
      const data = await json<{ warnings?: string[] }>(`${agents(agentId)}/start`, { method: 'POST' })
      return { warnings: data.warnings ?? [] }
    },
    stopAgent: async (agentId) => {
      const data = await json<{ warnings?: string[] }>(`${agents(agentId)}/stop`, { method: 'POST' })
      return { warnings: data.warnings ?? [] }
    },
    waitUntilRunning: async (agentId, opts = {}) => {
      const timeoutMs = opts.timeoutMs ?? 30_000
      const intervalMs = opts.intervalMs ?? 500
      const deadline = Date.now() + timeoutMs
      let lastSeen = 'unknown'
      const abortedError = (): ZooworkError => new ZooworkError(0, `waitUntilRunning(${agentId}) aborted`, 'aborted')
      const timeoutError = (): ZooworkError =>
        new ZooworkError(
          408,
          `agent ${agentId} did not reach status.desired_state=running within ${timeoutMs}ms ` +
            `(last seen: ${lastSeen})`,
          'timeout',
          { retryable: false },
        )
      for (;;) {
        if (opts.signal?.aborted) throw abortedError()
        const remaining = deadline - Date.now()
        if (remaining <= 0) throw timeoutError()

        // THE POLL ITSELF IS BOUNDED, not just the gap between polls. `fetch` has no default
        // timeout anywhere we run, so a gateway that accepts the connection and then stalls
        // would otherwise park this promise forever — outliving both `timeoutMs` and the
        // caller's `signal`, which is the exact never-returning readiness loop this helper
        // exists to prevent. The per-request signal fires on whichever comes first.
        const poll = new AbortController()
        const cancelPoll = (): void => poll.abort()
        opts.signal?.addEventListener('abort', cancelPoll, { once: true })
        const budget = setTimeout(cancelPoll, remaining)
        let agent: AgentRecord
        try {
          agent = await json<AgentRecord>(agents(agentId), { signal: poll.signal })
        } catch (e) {
          // Our own cancellation surfaces as a fetch AbortError; translate it into the two
          // outcomes this method documents instead of leaking a DOMException.
          if (poll.signal.aborted) throw opts.signal?.aborted ? abortedError() : timeoutError()
          throw e
        } finally {
          clearTimeout(budget)
          opts.signal?.removeEventListener('abort', cancelPoll)
        }

        // desired_state, never actual_state — see the doc comment on this method.
        lastSeen = agent.status?.desired_state ?? 'unknown'
        if (lastSeen === 'running') return agent
        if (Date.now() + intervalMs > deadline) throw timeoutError()
        await sleep(intervalMs, opts.signal)
      }
    },
    listAgentSkills: async (agentId, opts = {}) => {
      const data = await json<{ skills?: AgentSkill[] }>(
        `${agents(agentId)}/skills${opts.verbose ? '?verbose=true' : ''}`,
      )
      return data.skills ?? []
    },
    putAgentSkill: (agentId, skillId, opts = {}) =>
      json(`${agents(agentId)}/skills/${encodeURIComponent(skillId)}`, {
        method: 'PUT',
        body: JSON.stringify({ enabled: opts.enabled ?? true, version_pin: opts.versionPin ?? null }),
      }),
    deleteAgentSkill: async (agentId, skillId) => {
      await json(`${agents(agentId)}/skills/${encodeURIComponent(skillId)}`, { method: 'DELETE' })
    },

    listChannels: async (agentId) => {
      const data = await json<{ channels?: AgentChannel[] }>(`${agents(agentId)}/channels`)
      return data.channels ?? []
    },
    addChannel: (agentId, input) =>
      json(`${agents(agentId)}/channels`, { method: 'POST', body: JSON.stringify(input) }),
    updateChannel: (agentId, platform, input = {}) =>
      json(`${agents(agentId)}/channels/${encodeURIComponent(platform)}/update`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    removeChannel: async (agentId, platform, opts = {}) => {
      await json(`${agents(agentId)}/channels/${encodeURIComponent(platform)}/remove`, {
        method: 'POST',
        body: JSON.stringify({ account: opts.account ?? 'default' }),
      })
    },
    startChannelSetup: (agentId, platform, input = {}) =>
      json(`${agents(agentId)}/channels/${encodeURIComponent(platform)}/setup`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    pollChannelSetup: (agentId, platform, sessionId) =>
      json(`${agents(agentId)}/channels/${encodeURIComponent(platform)}/poll${query({ session_id: sessionId })}`),
    cancelChannelSetup: async (agentId, platform, sessionId) => {
      await json(
        `${agents(agentId)}/channels/${encodeURIComponent(platform)}/setup/cancel${query({ session_id: sessionId })}`,
        { method: 'POST' },
      )
    },
    waitForChannelSetup: async (agentId, platform, sessionId, opts = {}) => {
      const timeoutMs = opts.timeoutMs ?? 600_000
      const deadline = Date.now() + timeoutMs
      let lastStatus = 'unknown'
      const abortedError = (): ZooworkError =>
        new ZooworkError(0, `waitForChannelSetup(${agentId}, ${platform}, ${sessionId}) aborted`, 'aborted')
      const timeoutError = (): ZooworkError =>
        new ZooworkError(
          408,
          `${platform} setup session ${sessionId} still '${lastStatus}' after ${timeoutMs}ms — ` +
            'the QR may simply not have been scanned yet; the session itself expires server-side',
          'timeout',
          { retryable: false },
        )
      for (;;) {
        if (opts.signal?.aborted) throw abortedError()
        const remaining = deadline - Date.now()
        if (remaining <= 0) throw timeoutError()

        // Same in-flight bound as waitUntilRunning: without it, a stalled gateway would park
        // this promise past both the budget and the caller's signal.
        const poll = new AbortController()
        const cancelPoll = (): void => poll.abort()
        opts.signal?.addEventListener('abort', cancelPoll, { once: true })
        const budget = setTimeout(cancelPoll, remaining)
        let result: ChannelPollResult
        try {
          result = await json<ChannelPollResult>(
            `${agents(agentId)}/channels/${encodeURIComponent(platform)}/poll${query({ session_id: sessionId })}`,
            { signal: poll.signal },
          )
        } catch (e) {
          if (poll.signal.aborted) throw opts.signal?.aborted ? abortedError() : timeoutError()
          throw e
        } finally {
          clearTimeout(budget)
          opts.signal?.removeEventListener('abort', cancelPoll)
        }

        opts.onPoll?.(result)
        lastStatus = result.status ?? 'unknown'
        // Only a literal 'pending' keeps the loop alive… except that an UNKNOWN status is
        // treated as still-in-flight too (see ChannelPollResult): a new intermediate state on
        // the server should stretch the wait, not end it with a fake terminal result.
        const terminal = ['success', 'expired', 'denied', 'error'].includes(lastStatus)
        if (terminal) return result
        // Server semantics: poll_interval is in SECONDS. The floor only guards a 0/negative
        // value from ever busy-looping the gateway.
        const intervalMs = Math.max(250, (result.poll_interval ?? 5) * 1000)
        if (Date.now() + intervalMs > deadline) throw timeoutError()
        await sleep(intervalMs, opts.signal)
      }
    },
    // The Feishu-only spellings, kept for callers written against 0.3.x–0.4.x. `startFeishuSetup`
    // narrows the return type only — Feishu always answers `verification_uri_complete`.
    startFeishuSetup: (agentId, input = {}) =>
      client.startChannelSetup(agentId, 'feishu', input) as Promise<FeishuSetupSession>,
    pollFeishuSetup: (agentId, sessionId) => client.pollChannelSetup(agentId, 'feishu', sessionId),
    cancelFeishuSetup: (agentId, sessionId) => client.cancelChannelSetup(agentId, 'feishu', sessionId),
    waitForFeishuSetup: (agentId, sessionId, opts = {}) =>
      client.waitForChannelSetup(agentId, 'feishu', sessionId, opts),

    uploadSkill: (zip, opts) => {
      const form = skillForm(zip, opts)
      form.append('scope', opts.scope)
      return multipart<SkillRecord>('/skills', form, {
        ...(opts.idempotencyKey ? { headers: { 'Idempotency-Key': opts.idempotencyKey } } : {}),
      })
    },
    uploadSkillVersion: (skillId, zip, opts = {}) =>
      multipart<SkillVersionRecord>(`/skills/${encodeURIComponent(skillId)}/versions`, skillForm(zip, opts), {
        ...(opts.idempotencyKey ? { headers: { 'Idempotency-Key': opts.idempotencyKey } } : {}),
      }),
    listSkills: async (opts = {}) => {
      const data = await json<{ skills?: SkillRecord[] }>(
        `/skills${query({ scope: opts.scope, q: opts.q, page: opts.page })}`,
      )
      return data.skills ?? []
    },
    deleteSkill: async (skillId) => {
      await json(`/skills/${encodeURIComponent(skillId)}`, { method: 'DELETE' })
    },

    createSession: async (agentId: string, input: SessionCreateInput, idempotencyKey?: string): Promise<SessionRecord> => {
      const vaultFields = ['vault_ids', 'credential_bindings', 'external_user_ref', 'vault_binding_options'] as const
      const body = input as SessionCreateInput & Partial<SessionVaultFields>
      if (body != null && vaultFields.some(field => Object.prototype.propertyIsEnumerable.call(body, field) && body[field] !== undefined)) {
        if (body.isolation !== 'shared' && body.isolation !== 'session') {
          throw new TypeError("createSession with Vault fields requires isolation 'shared' or 'session'")
        }
        if (typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '') {
          throw new TypeError('createSession with Vault fields requires a nonblank Idempotency-Key')
        }
      }
      try {
        return await json<SessionRecord>(sessions(agentId), {
          method: 'POST',
          body: JSON.stringify(input),
          ...(idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : {}),
        })
      } catch (error) {
        throw error instanceof ZooworkError && hasCode(error, VAULT_SESSION_FIELDS_UNAVAILABLE)
          ? new VaultBetaUnavailableError(error)
          : error
      }
    },
    getSession: (agentId, sessionId, opts = {}) => {
      const q = new URLSearchParams()
      if (opts.history) q.set('history', 'true')
      if (opts.limit !== undefined) q.set('limit', String(opts.limit))
      const qs = q.toString()
      return json(`${sessions(agentId)}/${encodeURIComponent(sessionId)}${qs ? `?${qs}` : ''}`)
    },
    listSessions: async (agentId, opts = {}) => {
      const data = await json<{ sessions?: SessionRecord[] }>(`${sessions(agentId)}${query({ page: opts.page })}`)
      return data.sessions ?? []
    },
    listSessionPage: async (agentId, opts = {}) => {
      const data = await json<{ sessions?: SessionRecord[]; next_cursor?: string | null; includes_deleted?: true }>(
        `${sessions(agentId)}${query({
          cursor: opts.cursor ?? 'sls1:0',
          limit: opts.limit,
          exclude_channels: opts.excludeChannels?.join(','),
          include_surfaces: opts.includeSurfaces?.join(','),
          runtime_modes: opts.runtimeModes?.join(','),
          include_archived: opts.includeArchived === undefined ? undefined : String(opts.includeArchived),
          include_deleted: opts.includeDeleted === undefined ? undefined : String(opts.includeDeleted),
        })}`,
      )
      return {
        sessions: data.sessions ?? [],
        next_cursor: data.next_cursor ?? null,
        ...(data.includes_deleted === true ? { includes_deleted: true as const } : {}),
      }
    },
    archiveSession: async (agentId, sessionId) => {
      const data = await json<{ session_id?: string; archived?: boolean }>(
        `${sessions(agentId)}/${encodeURIComponent(sessionId)}/archive`,
        { method: 'POST' },
      )
      return { ...data, archived: data.archived ?? false }
    },
    deleteSession: async (agentId, sessionId) => {
      await json(`${sessions(agentId)}/${encodeURIComponent(sessionId)}`, { method: 'DELETE' })
    },
    getSessionModel: (agentId, sessionId) => json(`${sessions(agentId)}/${encodeURIComponent(sessionId)}/model`),
    updateSessionModel: (agentId, sessionId, update) =>
      json(`${sessions(agentId)}/${encodeURIComponent(sessionId)}/model`, {
        method: 'PUT',
        body: JSON.stringify(update),
      }),
    postEvents: async (agentId, sessionId, events) => {
      const data = await json<{ events?: { id?: string; type?: string; accepted?: boolean }[] }>(
        `${sessions(agentId)}/${encodeURIComponent(sessionId)}/events`,
        { method: 'POST', body: JSON.stringify({ events }) },
      )
      return { events: data.events ?? [] }
    },
    listEvents: async (agentId: string, sessionId: string, opts: ListEventsOptions & AnyEventPosition = {}) =>
      (await listEventsPage(agentId, sessionId, opts)).events,
    listEventsPage,
    listAllEvents: async (agentId: string, sessionId: string, opts: ListAllEventsOptions & AnyEventPosition = {}) => {
      if (opts.cursor !== undefined && opts.after !== undefined) {
        throw new TypeError('listAllEvents: pass either cursor or after, not both')
      }
      const pageSize = Math.min(Math.max(opts.pageSize ?? 500, 1), 500)
      const out: SessionEvent[] = []
      // Unified lane (default): follow the server's cursor until has_more is false.
      if (opts.after === undefined) {
        let pageCursor = opts.cursor
        const seen = new Set(pageCursor === undefined ? [] : [pageCursor])
        for (;;) {
          const page = await listEventsPage(agentId, sessionId, {
            ...(pageCursor !== undefined ? { cursor: pageCursor } : {}),
            ...(opts.types ? { types: opts.types } : {}),
            limit: pageSize,
          })
          // A repeated cursor means the walk can cycle. Keep the previously read pages.
          if (page.hasMore !== undefined && typeof page.nextCursor === 'string' && seen.has(page.nextCursor)) return out
          out.push(...page.events)
          if (page.hasMore === undefined) {
            // Before the first cursor this is a server without cursor pagination: a short
            // page already ends the history, a full one continues on the `after` walk below.
            // Mid-walk it is a protocol violation — return what we have rather than silently
            // switching to the engine-only lane and dropping input events.
            if (pageCursor !== undefined || page.events.length < pageSize) return out
            break
          }
          if (!page.hasMore || !page.nextCursor || page.events.length === 0) return out
          seen.add(page.nextCursor)
          pageCursor = page.nextCursor
        }
      }
      let cursor = opts.after ?? out.reduce((max, e) => (e.seq > max ? e.seq : max), 0)
      for (;;) {
        const { events: page } = await listEventsPage(agentId, sessionId, {
          after: cursor,
          ...(opts.types ? { types: opts.types } : {}),
          limit: pageSize,
        })
        // Anything at or below the cursor is a boundary replay — or a server that ignored
        // `after`. Dropping it keeps the result deduplicated AND the walk finite.
        const fresh = cursor > 0 ? page.filter((e) => e.seq > cursor) : page
        out.push(...fresh)
        const highest = fresh.reduce((max, e) => (e.seq > max ? e.seq : max), cursor)
        if (page.length < pageSize || highest <= cursor) return out
        cursor = highest
      }
    },

    async *streamEvents(agentId: string, sessionId: string, opts: StreamEventsOptions & AnyEventPosition = {}) {
      const after = opts.after ?? 0
      let lastSeq = after
      const qs = query(opts.cursor !== undefined ? { cursor: opts.cursor } : { after: after > 0 ? after : undefined })
      const path = `${sessions(agentId)}/${encodeURIComponent(sessionId)}/events/stream${qs}`
      try {
        const res = await doFetch(`${base}${path}`, {
          headers: { Authorization: `Bearer ${bearer}`, Accept: 'text/event-stream' },
          ...(opts.signal ? { signal: opts.signal } : {}),
        })
        if (!res.ok) throw httpError(res, await res.text().catch(() => ''))
        if (!res.body) return

        for await (const msg of parseSSE(res.body)) {
          if (msg.event === 'event_delta') continue
          if (!isObj(msg.data)) continue
          const ev = normalizeEvent(msg.data, msg.id)
          // The server already resumes from `after`; this guards the boundary event being
          // replayed when a dropped connection is re-established.
          if (ev.seq >= 0 && ev.seq <= lastSeq) continue
          if (ev.seq > lastSeq) lastSeq = ev.seq
          yield ev
        }
      } catch (e) {
        if (opts.signal?.aborted) return
        throw e
      }
    },

    listCustomToolCalls: async (agentId, opts = {}) => {
      const data = await json<{ custom_tool_calls?: CustomToolCallRecord[] }>(
        `${agents(agentId)}/custom_tool_calls${query({ status: opts.status, session_id: opts.sessionId })}`,
      )
      return data.custom_tool_calls ?? []
    },
    resolveCustomToolCall: (agentId, callId, input) => {
      const { isError, is_error, resolvedBy, resolved_by, ...body } = input
      return json(`${agents(agentId)}/custom_tool_calls/${encodeURIComponent(callId)}/result`, {
        method: 'POST',
        body: JSON.stringify({ ...body, is_error: is_error ?? isError, resolved_by: resolvedBy ?? resolved_by }),
      })
    },

    listApprovals: async (agentId, opts = {}) => {
      const data = await json<{ approvals?: ApprovalRecord[] }>(
        `${agents(agentId)}/approvals${query({ status: opts.status, session_id: opts.sessionId })}`,
      )
      return data.approvals ?? []
    },
    resolveApproval: (agentId, approvalId, input) =>
      json(`${agents(agentId)}/approvals/${encodeURIComponent(approvalId)}/resolve`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),

    getSystemPrompt: (agentId) => json(`${agents(agentId)}/system-prompt`),
    // The colon goes RAW here: this family matches the literal `system-prompt:preview` segment,
    // and both spellings pass the gateway (verified 2026-08-14) — so raw also serves the
    // deployment-internal direct mode, whose HTTP server never percent-decodes the path.
    previewSystemPrompt: (agentId, input) =>
      json(`${agents(agentId)}/system-prompt:preview`, { method: 'POST', body: JSON.stringify(input) }),
    upgradeSystemPrompt: (agentId, input) =>
      json(`${agents(agentId)}:upgrade-system-prompt`, { method: 'POST', body: JSON.stringify(input) }),

    listArtifacts: async (agentId, opts = {}) => {
      const sel = await artifactSelectors(agentId)
      const data = await json<ArtifactPage>(
        `${agents(agentId)}/artifacts${query({
          ...sel,
          page: opts.page,
          limit: opts.limit,
          session_id: opts.sessionId,
          source_path: opts.sourcePath,
          created_before: opts.createdBefore,
        })}`,
      )
      return { ...data, artifacts: data.artifacts ?? [] }
    },
    getArtifact: async (agentId, artifactId) => {
      const sel = await artifactSelectors(agentId)
      return json(`${agents(agentId)}/artifacts/${encodeURIComponent(artifactId)}${query({ ...sel })}`)
    },
    downloadArtifact: async (agentId, artifactId) => {
      const sel = await artifactSelectors(agentId)
      return json(`${agents(agentId)}/artifacts/${encodeURIComponent(artifactId)}:download${query({ ...sel })}`, {
        method: 'POST',
      })
    },
    deleteArtifact: async (agentId, artifactId) => {
      const sel = await artifactSelectors(agentId)
      return json(`${agents(agentId)}/artifacts/${encodeURIComponent(artifactId)}${query({ ...sel })}`, {
        method: 'DELETE',
      })
    },

    readConversationAttachment: async (agentId, sessionId, attachmentId) =>
      new Uint8Array(await new Response(await streamConversationAttachment(agentId, sessionId, attachmentId)).arrayBuffer()),
    streamConversationAttachment,
    getConversationAttachmentUrl: conversationAttachmentUrl,

    listSchedules: async (agentId) => {
      const data = await json<{ schedules?: ScheduleRecord[] }>(schedules(agentId))
      return data.schedules ?? []
    },
    createSchedule: (agentId, input, idempotencyKey) =>
      json(schedules(agentId), {
        method: 'POST',
        body: JSON.stringify(input),
        ...(idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : {}),
      }),
    getSchedule: (agentId, scheduleId) => json(`${schedules(agentId)}/${encodeURIComponent(scheduleId)}`),
    updateSchedule: (agentId, scheduleId, update) => {
      // Stripped rather than forwarded. Every one of these is a field `getSchedule()` hands you
      // and the PUT refuses: four are `server-derived` 400s, `sessionTarget` is an `immutable`
      // 400, and `scheduleSpec` is worse than a 400 — it is accepted and ignored, so echoing a
      // read back would answer 200 while quietly dropping the cadence change. The types already
      // refuse all six; this is what makes the same round trip work from JavaScript.
      const {
        sessionTarget: _immutable,
        scheduleSpec: _readShape,
        execution: _derived1,
        originMetadata: _derived2,
        contextSnapshot: _derived3,
        creatorPrincipalRef: _derived4,
        ...body
      } = update
      return json(`${schedules(agentId)}/${encodeURIComponent(scheduleId)}`, {
        method: 'PUT',
        body: JSON.stringify(body),
      })
    },
    deleteSchedule: async (agentId, scheduleId) => {
      await json(`${schedules(agentId)}/${encodeURIComponent(scheduleId)}`, { method: 'DELETE' })
    },
    triggerSchedule: async (agentId, scheduleId) => {
      const data = await json<{ schedule_name?: string; triggered?: boolean }>(
        `${schedules(agentId)}/${encodeURIComponent(scheduleId)}/trigger`,
        { method: 'POST' },
      )
      return { ...data, triggered: data.triggered ?? false }
    },
    listScheduleRuns: async (agentId, scheduleId, opts = {}) => {
      const data = await json<{ runs?: ScheduleRun[] }>(
        `${schedules(agentId)}/${encodeURIComponent(scheduleId)}/runs${query({ limit: opts.limit })}`,
      )
      return data.runs ?? []
    },
    wake: (agentId, input) => json(`${agents(agentId)}/wake`, { method: 'POST', body: JSON.stringify(input) }),

    exec,
    uploadFile,

    listEnvironments: async (opts = {}) => {
      const data = await json<{ environments?: EnvironmentRecord[] }>(`/environments${query({ page: opts.page })}`)
      return data.environments ?? []
    },
    getEnvironment: (environmentId) => json(environments(environmentId)),
    createEnvironment: (input, idempotencyKey) =>
      json('/environments', {
        method: 'POST',
        body: JSON.stringify(input),
        ...(idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : {}),
      }),
    // `%3A`, never a literal ':' — the engine misses the route on a raw colon and answers 404.
    archiveEnvironment: (environmentId) =>
      json(`/environments/${encodeURIComponent(environmentId)}%3Aarchive`, { method: 'POST' }),
    createEnvironmentVersion: (environmentId, config, idempotencyKey) =>
      json(`${environments(environmentId)}/versions`, {
        method: 'POST',
        body: JSON.stringify({ resource: { config } }),
        ...(idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : {}),
      }),
    getEnvironmentVersion: (environmentId, version, opts = {}) =>
      json(`${environments(environmentId)}/versions/${encodeURIComponent(String(version))}${query({ resource_class: opts.resourceClass })}`),
  }

  return client
}
