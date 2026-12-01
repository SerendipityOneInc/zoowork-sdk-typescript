/**
 * Session event normalization.
 *
 * The wire presents the SAME event in different shapes depending on where you read it:
 *
 *   unified lane (default)     → { id, seq, event_type, run_id, turn, payload, processed_at, created_at }
 *                                on BOTH transports; the SSE `id:` line carries a `pse1:` resume token
 *   deprecated `after` lane    → REST { seq, run_id, ... } stays snake_case, SSE frames arrive
 *                                camelCase { seq, runId, eventType, createdAt, ... }
 *
 * Durable shapes use event_type or eventType. Opt-in draft notices carry type at the top level.
 * normalizeEvent maps them to the same eventType field. Legacy shapes verified against staging 2026-08-05; unified lane
 * (input echo, pse1 cursors, idempotent postEvents) verified 2026-08-19.
 *
 * Durable events use SESSION_EVENT_TYPES or PUBLIC_INPUT_EVENT_TYPES. draft.updated is transient.
 * Unknown types pass through unchanged rather than throwing — the API is Developer Preview
 * and may add types within a version.
 */

import type { DraftUpdate } from './works.js'

/** Durable SESSION_EVENT_TYPES, mirrored from the API. */
export const SESSION_EVENT_TYPES = [
  'run.started',
  'run.finished',
  'chat.delta',
  'chat.final',
  'chat.aborted',
  'chat.error',
  'agent.lifecycle',
  'agent.assistant',
  'agent.thinking',
  'agent.tool',
  'agent.item',
  'agent.plan',
  'agent.approval',
  'agent.custom_tool_use',
  'agent.command_output',
  'agent.patch',
  'agent.compaction',
  'agent.error',
  'attachment.created',
  'message.outbound',
] as const

export type SessionEventType = (typeof SESSION_EVENT_TYPES)[number]

/** Your own inputs, echoed back in the unified event history. */
export const PUBLIC_INPUT_EVENT_TYPES = [
  'user.message',
  'user.interrupt',
  'user.tool_confirmation',
  'user.custom_tool_result',
  'system.message',
] as const

export type PublicInputEventType = (typeof PUBLIC_INPUT_EVENT_TYPES)[number]

/** A session event, normalized across the REST and SSE shapes. */
export interface SessionEvent {
  /**
   * Durable per-session sequence: strictly increasing, not necessarily contiguous. It orders
   * events; it is not a resume position. Transient draft notices use -1 here, with the draft
   * sequence in payload.seq. The unified history and the deprecated engine-only
   * lane number events differently, so never pass it as `after`. Resume with `cursor`.
   */
  seq: number
  eventType: SessionEventType | PublicInputEventType | DraftUpdate['type'] | string
  payload: Record<string, unknown>
  runId?: string
  turn?: number
  createdAt?: string
  /** Event id, when the server sends one. */
  id?: string
  /** Input events only: `null` while queued, set once the agent has consumed it. */
  processedAt?: string | null
  /**
   * Opaque resume token, set only on events from `streamEvents`. Listed events do not carry
   * one; resume a listing from its page's `nextCursor`.
   */
  cursor?: string
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object'
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

/** Accepts either wire shape (and an SSE `id:` line as the seq fallback). */
export function normalizeEvent(raw: unknown, sseId?: string): SessionEvent {
  const r = isObj(raw) ? raw : {}
  if (r.type === 'draft.updated') return { seq: -1, eventType: 'draft.updated', payload: r }
  let seq = typeof r.seq === 'number' ? r.seq : -1
  // A bare-integer id is the deprecated lane's seq; any other id is an opaque resume token,
  // so a future token version keeps stamping `cursor` (only the seq fallback pins `pse1:`).
  const numericId = sseId !== undefined ? Number(sseId) : Number.NaN
  const cursor = sseId !== undefined && !Number.isFinite(numericId) ? sseId : undefined
  if (seq < 0 && sseId !== undefined) {
    const n = cursor === undefined ? numericId : Number(sseId.startsWith('pse1:') ? sseId.slice(5) : Number.NaN)
    if (Number.isFinite(n)) seq = n
  }
  const turn = typeof r.turn === 'number' ? r.turn : undefined
  const processedAt = 'processed_at' in r ? (str(r.processed_at) ?? null) : undefined
  return {
    seq,
    eventType: str(r.eventType) ?? str(r.event_type) ?? '',
    payload: isObj(r.payload) ? r.payload : {},
    ...(str(r.runId) ?? str(r.run_id) ? { runId: (str(r.runId) ?? str(r.run_id))! } : {}),
    ...(turn !== undefined ? { turn } : {}),
    ...(str(r.createdAt) ?? str(r.created_at) ? { createdAt: (str(r.createdAt) ?? str(r.created_at))! } : {}),
    ...(str(r.id) ? { id: str(r.id)! } : {}),
    ...(processedAt !== undefined ? { processedAt } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  }
}

/** Typed payload for a snapshot or skipped draft notice. */
export function draftUpdate(event: SessionEvent): DraftUpdate | undefined {
  const { payload } = event
  if (event.eventType !== 'draft.updated' || (payload.kind !== 'snapshot' && payload.kind !== 'skipped')) return
  return payload as DraftUpdate
}

/**
 * A run ends with `run.finished`. Its `payload.status` is `succeeded` | `failed` | `aborted`.
 *
 * Note that a run can finish `succeeded` even when individual tool calls errored — an
 * `agent.tool` event with `payload.isError === true` does not fail the run. Do not infer
 * turn success from the absence of tool errors.
 */
export function isRunFinished(e: SessionEvent): boolean {
  return e.eventType === 'run.finished'
}

export function runOutcome(e: SessionEvent): 'succeeded' | 'failed' | 'aborted' | undefined {
  if (!isRunFinished(e)) return undefined
  const s = e.payload.status
  return s === 'succeeded' || s === 'failed' || s === 'aborted' ? s : undefined
}

/**
 * Text of one chat message — the `{ role, content }` shape that appears both as an
 * `agent.assistant` event's `payload.message` and as a transcript row's `entry.message`.
 *
 * `content` is normally an array of blocks; only `{ type: 'text', text }` blocks carry
 * text (tool-call blocks don't), and one message may hold several. A plain string is
 * accepted too — that is how write-side `user.message` content comes back.
 */
export function messageText(message: unknown): string {
  if (!isObj(message)) return ''
  const c = message.content
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return c.map((b) => (isObj(b) && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('')
}

/**
 * Assistant text for an `agent.assistant` event; '' for every other event type.
 *
 * The text lives at `payload.message.content[]` — see `messageText`.
 */
export function assistantText(e: SessionEvent): string {
  if (e.eventType !== 'agent.assistant') return ''
  return messageText(e.payload.message)
}

/** Reasoning text for an `agent.thinking` event; '' for every other type. */
export function thinkingText(e: SessionEvent): string {
  if (e.eventType !== 'agent.thinking') return ''
  return typeof e.payload.text === 'string' ? e.payload.text : ''
}

export interface ToolCall {
  phase: 'start' | 'end' | 'blocked'
  toolName: string
  toolCallId: string
  args?: Record<string, unknown>
  isError?: boolean
  resultPreview?: string
}

export interface CustomToolUse {
  phase: 'requested' | 'resolved'
  callId: string
  toolCallId?: string
  name?: string
  input?: Record<string, unknown>
  timeoutAt?: string
  outcome?: 'completed' | 'timeout' | 'cancelled'
  isError?: boolean
  endTurn?: boolean
  resolvedBy?: string
  resolutionChannel?: string
}

/** Application-executed custom-tool activity; undefined for every other event type. */
export function customToolUse(e: SessionEvent): CustomToolUse | undefined {
  if (e.eventType !== 'agent.custom_tool_use') return undefined
  const p = e.payload
  const outcome = p.outcome === 'completed' || p.outcome === 'timeout' || p.outcome === 'cancelled' ? p.outcome : undefined
  return {
    phase: p.phase === 'resolved' ? 'resolved' : 'requested',
    callId: typeof p.callId === 'string' ? p.callId : '',
    ...(typeof p.toolCallId === 'string' ? { toolCallId: p.toolCallId } : {}),
    ...(typeof p.name === 'string' ? { name: p.name } : {}),
    ...(isObj(p.input) ? { input: p.input } : {}),
    ...(typeof p.timeoutAt === 'string' ? { timeoutAt: p.timeoutAt } : {}),
    ...(outcome ? { outcome } : {}),
    ...(typeof p.isError === 'boolean' ? { isError: p.isError } : {}),
    ...(typeof p.endTurn === 'boolean' ? { endTurn: p.endTurn } : {}),
    ...(typeof p.resolvedBy === 'string' ? { resolvedBy: p.resolvedBy } : {}),
    ...(typeof p.resolutionChannel === 'string' ? { resolutionChannel: p.resolutionChannel } : {}),
  }
}

/**
 * Tool activity for an `agent.tool` event; undefined for every other type.
 *
 * One tool call produces TWO events sharing a `toolCallId`: `phase: 'start'` carries `args`,
 * `phase: 'end'` carries `isError` and `resultPreview`. Pair them by `toolCallId` — they are
 * NOT adjacent in the stream when calls run concurrently.
 *
 * `phase: 'blocked'` ends the call without execution; no `end` follows. Reasons include
 * policy denial, approval denial/timeout/cancellation, or interruption. Inspect
 * `e.payload.deniedReason` for the reason. Approval waiting uses `agent.approval` with `phase: 'requested'`,
 * followed by `phase: 'resolved'`. A resolution is not proof of successful execution.
 */
export function toolCall(e: SessionEvent): ToolCall | undefined {
  if (e.eventType !== 'agent.tool') return undefined
  const p = e.payload
  const phase = p.phase === 'end' ? 'end' : p.phase === 'blocked' ? 'blocked' : 'start'
  return {
    phase,
    toolName: typeof p.toolName === 'string' ? p.toolName : '',
    toolCallId: typeof p.toolCallId === 'string' ? p.toolCallId : '',
    ...(isObj(p.args) ? { args: p.args } : {}),
    ...(typeof p.isError === 'boolean' ? { isError: p.isError } : {}),
    ...(typeof p.resultPreview === 'string' ? { resultPreview: p.resultPreview } : {}),
  }
}
