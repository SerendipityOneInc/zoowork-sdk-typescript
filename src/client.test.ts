/**
 * Offline contract tests for the client: every request this SDK makes is asserted against a
 * stub `fetch`, so the wire shape is pinned WITHOUT staging.
 *
 * These exist because the staging observations behind this SDK (the `%3A` archive encoding,
 * the `sessionTarget` strip, `desired_state` vs `actual_state`, the silent 500-event
 * truncation) are expensive to re-derive and easy to undo by accident. Each one is locked
 * here by the assertion nearest to it.
 *
 * The RESPONSE half lives in `responses.test.ts`, replayed from recorded staging bodies.
 *
 * Everything is imported through `./index.js`, the published entry point — the same specifier a
 * consumer resolves — so a symbol that falls out of `src/index.ts` fails a test here rather than
 * somebody's build.
 */
import { expect, expectTypeOf, test } from 'vitest'
import { createZooworkClient, DEFAULT_BASE_URL, ZooworkError, type AgentResource, type UpdateChannelInput, type ScheduleInput, type ScheduleUpdate, type ThinkingLevel, type AgentUpdate } from './index.js'

const BASE = 'https://api.test/service/v1'
const KEY = 'zct_test_key'

interface Recorded {
  url: string
  method: string
  headers: Record<string, string>
  body: unknown
  signal?: AbortSignal
}

interface Reply {
  status?: number
  body?: string
}

type Responder = (call: Recorded, index: number) => Reply | Response | Promise<Reply | Response>

/**
 * `process.env` without a Node type dependency — the SDK ships no `@types/node` on purpose
 * (it targets Workers and browsers too), so the tests read the environment the same guarded
 * way `readEnv` does.
 */
const procEnv = (): Record<string, string | undefined> =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}

/** A stub fetch that records every call and answers from `responder`. */
function harness(responder: Responder | Reply) {
  const calls: Recorded[] = []
  const fetchImpl = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const rec: Recorded = {
      url: input,
      method: init.method ?? 'GET',
      headers: (init.headers ?? {}) as Record<string, string>,
      body: init.body,
      ...(init.signal ? { signal: init.signal } : {}),
    }
    calls.push(rec)
    const out = typeof responder === 'function' ? await responder(rec, calls.length - 1) : responder
    if (out instanceof Response) return out
    // `null`, not `''`: 204/205/304 reject a non-null body at construction.
    return new Response(out.body ?? null, { status: out.status ?? 200 })
  }
  const client = createZooworkClient({ apiKey: KEY, baseUrl: BASE, fetch: fetchImpl })
  return { calls, client }
}

const jsonReply = (value: unknown): Reply => ({ body: JSON.stringify(value) })

/** The path (with query) of the n-th recorded call, base stripped. */
const path = (calls: Recorded[], n = 0): string => calls[n]!.url.slice(BASE.length)

async function rejection(p: Promise<unknown>): Promise<ZooworkError> {
  try {
    await p
  } catch (e) {
    return e as ZooworkError
  }
  throw new Error('expected a rejection, got a resolved promise')
}

/** A fetch that never answers — the stalled-gateway case. Rejects only when cancelled. */
const stalledFetch = async (_input: string, init: RequestInit = {}): Promise<Response> => {
  const signal = init.signal as AbortSignal | undefined
  return new Promise<Response>((_resolve, reject) => {
    const fail = (): void => reject(new DOMException('The operation was aborted.', 'AbortError'))
    if (signal?.aborted) {
      fail()
      return
    }
    signal?.addEventListener('abort', fail, { once: true })
  })
}

// ── construction ───────────────────────────────────────────────────────────

test('construction refuses to build a client with no key at all', () => {
  const env = procEnv()
  const saved = env.ZOOWORK_API_KEY
  delete env.ZOOWORK_API_KEY
  try {
    expect(() => createZooworkClient({ baseUrl: BASE })).toThrow(/No ZooWork API key/)
  } finally {
    if (saved !== undefined) env.ZOOWORK_API_KEY = saved
  }
})

test('construction falls back to ZOOWORK_API_KEY / ZOOWORK_BASE_URL, and strips trailing slashes', async () => {
  const env = procEnv()
  const savedKey = env.ZOOWORK_API_KEY
  const savedUrl = env.ZOOWORK_BASE_URL
  env.ZOOWORK_API_KEY = 'zct_from_env'
  env.ZOOWORK_BASE_URL = 'https://env.test/service/v1///'
  try {
    const calls: Recorded[] = []
    const client = createZooworkClient({
      fetch: async (input, init = {}) => {
        calls.push({ url: input, method: init.method ?? 'GET', headers: (init.headers ?? {}) as Record<string, string>, body: init.body })
        return new Response('[]')
      },
    })
    await client.listModels()
    expect(calls[0]!.url).toBe('https://env.test/service/v1/models')
    expect(calls[0]!.headers.Authorization).toBe('Bearer zct_from_env')
  } finally {
    if (savedKey === undefined) delete env.ZOOWORK_API_KEY
    else env.ZOOWORK_API_KEY = savedKey
    if (savedUrl === undefined) delete env.ZOOWORK_BASE_URL
    else env.ZOOWORK_BASE_URL = savedUrl
  }
})

test('construction accepts the privileged serviceToken auth as the bearer', async () => {
  const calls: Recorded[] = []
  const client = createZooworkClient({
    auth: { serviceToken: 'svc_internal' },
    baseUrl: BASE,
    fetch: async (input, init = {}) => {
      calls.push({ url: input, method: init.method ?? 'GET', headers: (init.headers ?? {}) as Record<string, string>, body: init.body })
      return new Response('[]')
    },
  })
  await client.listModels()
  expect(calls[0]!.headers.Authorization).toBe('Bearer svc_internal')
})

test('DEFAULT_BASE_URL carries the /service/v1 gateway prefix', () => {
  expect(DEFAULT_BASE_URL.endsWith('/service/v1')).toBe(true)
})

// ── models / agents ────────────────────────────────────────────────────────

test('listModels accepts both the bare-array and the {models} envelope', async () => {
  const a = harness(jsonReply([{ model: 'm1' }]))
  expect(await a.client.listModels()).toEqual([{ model: 'm1' }])
  expect(path(a.calls)).toBe('/models')

  const b = harness(jsonReply({ models: [{ model: 'm2' }] }))
  expect(await b.client.listModels()).toEqual([{ model: 'm2' }])

  const c = harness(jsonReply({}))
  expect(await c.client.listModels()).toEqual([])
})

test('listModels preserves model lifecycle metadata', async () => {
  const model = {
    model: 'litellm/example',
    selectable: false,
    lifecycle_status: 'draining',
    expired_fallback_to: 'litellm/replacement',
  }
  const { client } = harness(jsonReply([model]))
  expect(await client.listModels()).toEqual([model])
})

test('listModels exposes thinking levels and AgentResource accepts model.thinking', async () => {
  const model = { model: 'litellm/example', thinking: { default: 'medium', levels: ['off', 'low', 'medium', 'high'] } }
  const { client } = harness(jsonReply([model]))
  const [row] = await client.listModels()
  expectTypeOf(row.thinking).toEqualTypeOf<{ default: ThinkingLevel; levels: ThinkingLevel[] } | undefined>()
  expect(row.thinking?.levels).toEqual(['off', 'low', 'medium', 'high'])
  const resource: AgentResource = { name: 'a', model: { primary: row.model, thinking: row.thinking?.default } }
  const cleared: AgentResource = { name: 'a', model: { primary: row.model, thinking: null } }
  expect(resource.model?.thinking).toBe('medium')
  expect(cleared.model?.thinking).toBeNull()
  const turn: ScheduleInput = { schedule_id: 's', schedule: { kind: 'cron', expr: '0 9 * * *' }, payload: { kind: 'agentTurn', thinking: 'low' } }
  const turnCleared: ScheduleInput = { ...turn, payload: { kind: 'agentTurn', thinking: null } }
  expect([turn.payload.thinking, turnCleared.payload.thinking]).toEqual(['low', null])
  // @ts-expect-error not a thinking level
  const bad: AgentResource = { name: 'a', model: { primary: 'm', thinking: 'extreme' } }
  void bad
})

test('AgentResource and AgentRecord type the Memory dreaming setting', async () => {
  const resource: AgentResource = { name: 'a', memory: { dreaming: { enabled: false } } }
  const { calls, client } = harness(jsonReply({ agent_id: 'agt_1', memory: { dreaming: { enabled: false } } }))
  await client.createAgent({ resource })
  expect(JSON.parse(calls[0]!.body as string).resource.memory).toEqual({ dreaming: { enabled: false } })
  const read = await client.getAgent('agt_1')
  expectTypeOf(read.memory).toEqualTypeOf<{ dreaming: { enabled: boolean } } | undefined>()
  expect(read.memory?.dreaming.enabled).toBe(false)
  // @ts-expect-error memory accepts only dreaming
  const bad: AgentResource = { name: 'a', memory: { compaction: true } }
  void bad
})

test('createAgent POSTs the envelope and sends Idempotency-Key only when given one', async () => {
  const { calls, client } = harness(jsonReply({ agent_id: 'agt_1', config_version: 1 }))
  const input = { resource: { name: 'a' }, ownership: { owner_uid: 'u', org_id: 'o' } }
  const created = await client.createAgent(input, 'key-1')
  expect(created.agent_id).toBe('agt_1')
  expect([calls[0]!.method, path(calls)]).toEqual(['POST', '/agents'])
  expect(JSON.parse(calls[0]!.body as string)).toEqual({
    resource: { name: 'a', onboarding: false },
    ownership: { owner_uid: 'u', org_id: 'o' },
  })
  expect(calls[0]!.headers['Idempotency-Key']).toBe('key-1')
  expect(calls[0]!.headers['Content-Type']).toBe('application/json')

  const bare = harness(jsonReply({ agent_id: 'agt_1' }))
  await bare.client.createAgent(input)
  expect('Idempotency-Key' in bare.calls[0]!.headers).toBe(false)
})

test('createAgent strips warm and forces onboarding: false, and omits ownership when not given', async () => {
  const { calls, client } = harness(jsonReply({ agent_id: 'agt_1' }))
  // JS callers bypass the types — the runtime strip is what actually protects them:
  // `warm` races the platform credential seeding (zooclaw-engine#791) and the
  // onboarding interview is never what an API caller wants.
  const resource = { name: 'a', warm: true, onboarding: true } as unknown as AgentResource
  await client.createAgent({ resource })
  expect(JSON.parse(calls[0]!.body as string)).toEqual({
    resource: { name: 'a', onboarding: false },
  })
})

test('listAgents exposes page data and builds label.* / page query from the options supplied', async () => {
  const all = harness(jsonReply({ page: 1, page_size: 100, total: 1, agents: [{ agent_id: 'agt_1' }] }))
  expect((await all.client.listAgents()).data).toEqual([{ agent_id: 'agt_1' }])
  expect(path(all.calls)).toBe('/agents')

  const filtered = harness(jsonReply({ page: 2, page_size: 100, total: 0, agents: [] }))
  await filtered.client.listAgents({ labels: { workspace_id: 'w1', pack_id: 'p 1' }, page: 2 })
  expect(path(filtered.calls)).toBe('/agents?page=2&label.workspace_id=w1&label.pack_id=p+1')

  const empty = harness(jsonReply({ page: 1, page_size: 100, total: 0, agents: [] }))
  expect((await empty.client.listAgents()).data).toEqual([])
})

test('agent ids are percent-encoded into the path', async () => {
  const { calls, client } = harness(jsonReply({ agent_id: 'a/b' }))
  await client.getAgent('a/b')
  expect(path(calls)).toBe('/agents/a%2Fb')
})

test('updateAgent PUTs the sections verbatim', async () => {
  const { calls, client } = harness(jsonReply({ agent_id: 'agt_1' }))
  await client.updateAgent('agt_1', { model: { primary: 'm' } })
  expect([calls[0]!.method, path(calls)]).toEqual(['PUT', '/agents/agt_1'])
  expect(JSON.parse(calls[0]!.body as string)).toEqual({ model: { primary: 'm' } })
})

test('thinking, including null, reaches the wire on updateAgent / createSchedule / updateSchedule', async () => {
  const { calls, client } = harness(jsonReply({}))
  const clear = { model: { thinking: null } } satisfies AgentUpdate
  await client.updateAgent('agt_1', clear)
  await client.createSchedule('agt_1', {
    schedule_id: 's',
    schedule: { kind: 'cron', expr: '0 9 * * *' },
    payload: { kind: 'agentTurn', thinking: 'high' },
  })
  await client.updateSchedule('agt_1', 's', { payload: { kind: 'agentTurn', thinking: null } })
  const bodies = calls.map((c) => JSON.parse(c.body as string))
  expect(bodies[0]).toEqual({ model: { thinking: null } })
  expect(bodies[1].payload.thinking).toBe('high')
  expect('thinking' in bodies[2].payload).toBe(true)
  expect(bodies[2].payload.thinking).toBeNull()
  // @ts-expect-error not a thinking level
  const bad: AgentUpdate = { model: { thinking: 'extreme' } }
  void bad
})

test('deleteAgent tolerates a 204 with no body', async () => {
  const { calls, client } = harness({ status: 204 })
  await expect(client.deleteAgent('agt_1')).resolves.toBeUndefined()
  expect(calls[0]!.method).toBe('DELETE')
})

test('start/stop default warnings to an empty array', async () => {
  const started = harness(jsonReply({ warnings: ['channel_routes_reload_failed'] }))
  expect(await started.client.startAgent('agt_1')).toEqual({ warnings: ['channel_routes_reload_failed'] })
  expect([started.calls[0]!.method, path(started.calls)]).toEqual(['POST', '/agents/agt_1/start'])

  const stopped = harness(jsonReply({}))
  expect(await stopped.client.stopAgent('agt_1')).toEqual({ warnings: [] })
  expect(path(stopped.calls)).toBe('/agents/agt_1/stop')
})

// ── waitUntilRunning ───────────────────────────────────────────────────────

test('waitUntilRunning polls desired_state and IGNORES actual_state', async () => {
  // actual_state parks at 'activating' for an API-only agent and never says 'running' —
  // a loop that watched it would hang here forever.
  const pages = [
    jsonReply({ agent_id: 'a', status: { desired_state: 'stopped', actual_state: 'running' } }),
    jsonReply({ agent_id: 'a', status: { desired_state: 'running', actual_state: 'activating' } }),
  ]
  const { calls, client } = harness((_c, i) => pages[Math.min(i, pages.length - 1)]!)
  const agent = await client.waitUntilRunning('a', { intervalMs: 5, timeoutMs: 2000 })
  expect(agent.status?.desired_state).toBe('running')
  expect(calls.length).toBe(2)
  expect(path(calls)).toBe('/agents/a')
})

test('waitUntilRunning throws 408/timeout when the agent never gets there', async () => {
  const { client } = harness(jsonReply({ agent_id: 'a', status: { desired_state: 'stopped' } }))
  const err = await rejection(client.waitUntilRunning('a', { timeoutMs: 120, intervalMs: 20 }))
  expect(err).toBeInstanceOf(ZooworkError)
  expect([err.status, err.type, err.retryable]).toEqual([408, 'timeout', false])
  expect(err.message).toContain('last seen: stopped')
})

test('waitUntilRunning throws 0/aborted for a signal that is already aborted', async () => {
  const { calls, client } = harness(jsonReply({ agent_id: 'a', status: { desired_state: 'stopped' } }))
  const ctl = new AbortController()
  ctl.abort()
  const err = await rejection(client.waitUntilRunning('a', { signal: ctl.signal }))
  expect([err.status, err.type]).toEqual([0, 'aborted'])
  expect(calls.length).toBe(0) // it never even asked
})

test('waitUntilRunning honors timeoutMs while a request is IN FLIGHT (stalled gateway)', async () => {
  // Regression: `fetch` has no default timeout, so an unbounded poll parks the promise
  // forever on a gateway that accepts the connection and then stalls.
  const client = createZooworkClient({ apiKey: KEY, baseUrl: BASE, fetch: stalledFetch })
  const started = Date.now()
  const err = await rejection(client.waitUntilRunning('a', { timeoutMs: 150, intervalMs: 50 }))
  expect([err.status, err.type]).toEqual([408, 'timeout'])
  expect(Date.now() - started).toBeLessThan(2000)
})

test('waitUntilRunning honors an abort while a request is IN FLIGHT', async () => {
  const client = createZooworkClient({ apiKey: KEY, baseUrl: BASE, fetch: stalledFetch })
  const ctl = new AbortController()
  setTimeout(() => ctl.abort(), 30)
  const started = Date.now()
  const err = await rejection(client.waitUntilRunning('a', { timeoutMs: 60_000, intervalMs: 50, signal: ctl.signal }))
  expect([err.status, err.type]).toEqual([0, 'aborted'])
  expect(Date.now() - started).toBeLessThan(5000) // not the 60s budget
})

test('waitUntilRunning does not sleep out the rest of its interval after an abort', async () => {
  // The abort lands DURING the request, on a stub that ignores signals — so it is the
  // sleep, not the fetch, that has to notice an already-aborted signal.
  const client = createZooworkClient({
    apiKey: KEY,
    baseUrl: BASE,
    fetch: async () =>
      new Promise<Response>((resolve) =>
        setTimeout(() => resolve(new Response(JSON.stringify({ agent_id: 'a', status: { desired_state: 'stopped' } }))), 20),
      ),
  })
  const ctl = new AbortController()
  setTimeout(() => ctl.abort(), 5)
  const started = Date.now()
  const err = await rejection(client.waitUntilRunning('a', { timeoutMs: 600_000, intervalMs: 3000, signal: ctl.signal }))
  expect([err.status, err.type]).toEqual([0, 'aborted'])
  expect(Date.now() - started).toBeLessThan(1500) // NOT the 3000ms poll interval
})

// ── skills ─────────────────────────────────────────────────────────────────

test('listAgentSkills adds ?verbose=true only when asked', async () => {
  const plain = harness(jsonReply({ skills: [{ skill_id: 's1' }] }))
  expect(await plain.client.listAgentSkills('a')).toEqual([{ skill_id: 's1' }])
  expect(path(plain.calls)).toBe('/agents/a/skills')

  const verbose = harness(jsonReply({}))
  expect(await verbose.client.listAgentSkills('a', { verbose: true })).toEqual([])
  expect(path(verbose.calls)).toBe('/agents/a/skills?verbose=true')
})

test('putAgentSkill defaults to enabled and an unpinned version', async () => {
  const { calls, client } = harness(jsonReply({ config_version: 4 }))
  await client.putAgentSkill('a', 'skl_1')
  expect([calls[0]!.method, path(calls)]).toEqual(['PUT', '/agents/a/skills/skl_1'])
  expect(JSON.parse(calls[0]!.body as string)).toEqual({ enabled: true, version_pin: null })

  const pinned = harness(jsonReply({}))
  await pinned.client.putAgentSkill('a', 'skl_1', { enabled: false, versionPin: 3 })
  expect(JSON.parse(pinned.calls[0]!.body as string)).toEqual({ enabled: false, version_pin: 3 })
})

test.each(['project', 'org', 'personal'] as const)('uploadSkill preserves %s scope and multipart boundaries', async (scope) => {
  const { calls, client } = harness(jsonReply({ skill_id: 'skl_1', latest_version: '1' }))
  const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04])
  const rec = await client.uploadSkill(zip, { scope, fileName: 'market-research.zip', description: 'd', idempotencyKey: 'k' })
  expect(rec.skill_id).toBe('skl_1')
  expect([calls[0]!.method, path(calls)]).toEqual(['POST', '/skills'])
  // Hand-writing the boundary produces a body the server cannot parse, so the SDK must NOT
  // set Content-Type here.
  expect('Content-Type' in calls[0]!.headers).toBe(false)
  expect(calls[0]!.headers['Idempotency-Key']).toBe('k')
  const form = calls[0]!.body as FormData
  expect(form.get('scope')).toBe(scope)
  expect(form.has('org_id')).toBe(false)
  expect(form.has('project_id')).toBe(false)
  expect(form.get('description')).toBe('d')
  const file = form.get('files[]') as File
  expect(file.name).toBe('market-research.zip')
  expect(await file.arrayBuffer()).toEqual(zip.buffer)
})

test('uploadSkillVersion targets /skills/{id}/versions and defaults the filename', async () => {
  const { calls, client } = harness(jsonReply({ skill_id: 'skl_1' }))
  await client.uploadSkillVersion('skl 1', new Blob([new Uint8Array([1])]))
  expect(path(calls)).toBe('/skills/skl%201/versions')
  const form = calls[0]!.body as FormData
  expect((form.get('files[]') as File).name).toBe('skill.zip')
  expect(form.get('description')).toBe(null)
})

test('listSkills builds its query from the options actually supplied', async () => {
  const all = harness(jsonReply({ skills: [] }))
  await all.client.listSkills()
  expect(path(all.calls)).toBe('/skills')

  const filtered = harness(jsonReply({ skills: [{ skill_id: 's' }] }))
  await filtered.client.listSkills({ scope: 'org', q: 'market research', page: 2 })
  expect(path(filtered.calls)).toBe('/skills?scope=org&q=market+research&page=2')
})

test('deleteSkill DELETEs the encoded id', async () => {
  const { calls, client } = harness({ status: 204 })
  await client.deleteSkill('skl/1')
  expect([calls[0]!.method, path(calls)]).toEqual(['DELETE', '/skills/skl%2F1'])
})

// ── sessions & events ──────────────────────────────────────────────────────

test('createSession posts the input and forwards an idempotency key', async () => {
  const { calls, client } = harness(jsonReply({ session_id: 'ses_1' }))
  await client.createSession('a', { metadata: { k: 'v' } }, 'idem')
  expect([calls[0]!.method, path(calls)]).toEqual(['POST', '/agents/a/sessions'])
  expect(JSON.parse(calls[0]!.body as string)).toEqual({ metadata: { k: 'v' } })
  expect(calls[0]!.headers['Idempotency-Key']).toBe('idem')
})

test('getSession sends history/limit only when requested', async () => {
  const plain = harness(jsonReply({ session_id: 's' }))
  await plain.client.getSession('a', 's')
  expect(path(plain.calls)).toBe('/agents/a/sessions/s')

  const full = harness(jsonReply({ session_id: 's', history: [] }))
  await full.client.getSession('a', 's', { history: true, limit: 20 })
  expect(path(full.calls)).toBe('/agents/a/sessions/s?history=true&limit=20')
})

test('listSessions pages, archiveSession normalizes, deleteSession is a 204 DELETE', async () => {
  const listed = harness(jsonReply({ sessions: [{ session_id: 's1' }], page: 2 }))
  expect(await listed.client.listSessions('a', { page: 2 })).toEqual([{ session_id: 's1' }])
  expect(path(listed.calls)).toBe('/agents/a/sessions?page=2')

  const archived = harness(jsonReply({ session_id: 's1', archived: true }))
  expect(await archived.client.archiveSession('a', 's1')).toEqual({ session_id: 's1', archived: true })
  expect([archived.calls[0]!.method, path(archived.calls)]).toEqual(['POST', '/agents/a/sessions/s1/archive'])

  const silent = harness(jsonReply({}))
  expect((await silent.client.archiveSession('a', 's1')).archived).toBe(false)

  const deleted = harness({ status: 204 })
  await expect(deleted.client.deleteSession('a', 's1')).resolves.toBeUndefined()
  expect([deleted.calls[0]!.method, path(deleted.calls)]).toEqual(['DELETE', '/agents/a/sessions/s1'])
})

test('listSessionPage selects the cursor lane and preserves its filters and response cursors', async () => {
  const { calls, client } = harness(jsonReply({
    sessions: [{ session_id: 's1', list_cursor: 'sls1:row', deleted: true }],
    next_cursor: 'sls1:next',
    includes_deleted: true,
  }))
  expect(await client.listSessionPage('a', {
    limit: 25,
    excludeChannels: ['api', 'slack'],
    includeSurfaces: ['inbox'],
    runtimeModes: ['active', 'preview'],
    includeArchived: false,
    includeDeleted: true,
  })).toEqual({
    sessions: [{ session_id: 's1', list_cursor: 'sls1:row', deleted: true }],
    next_cursor: 'sls1:next',
    includes_deleted: true,
  })
  expect(path(calls)).toBe(
    '/agents/a/sessions?cursor=sls1%3A0&limit=25&exclude_channels=api%2Cslack&include_surfaces=inbox&runtime_modes=active%2Cpreview&include_archived=false&include_deleted=true',
  )

  const next = harness(jsonReply({ sessions: [] }))
  expect(await next.client.listSessionPage('a', { cursor: 'opaque' })).toEqual({ sessions: [], next_cursor: null })
  expect(path(next.calls)).toBe('/agents/a/sessions?cursor=opaque')
})

test('postEvents wraps the events and defaults the receipt', async () => {
  const { calls, client } = harness(jsonReply({ events: [{ id: 'e1', accepted: true }] }))
  const out = await client.postEvents('a', 's', [{ type: 'user.message', content: 'hi' }])
  expect(out.events).toEqual([{ id: 'e1', accepted: true }])
  expect(path(calls)).toBe('/agents/a/sessions/s/events')
  expect(JSON.parse(calls[0]!.body as string)).toEqual({ events: [{ type: 'user.message', content: 'hi' }] })

  const empty = harness(jsonReply({}))
  expect((await empty.client.postEvents('a', 's', [])).events).toEqual([])
})

test('listEvents passes after/types/limit and normalizes the REST wire shape', async () => {
  const { calls, client } = harness(
    jsonReply({ events: [{ seq: 7, event_type: 'agent.assistant', payload: { message: {} }, run_id: 'r1', created_at: 't' }] }),
  )
  const events = await client.listEvents('a', 's', { after: 3, types: ['agent.assistant', 'run.finished'], limit: 50 })
  expect(path(calls)).toBe('/agents/a/sessions/s/events?after=3&types=agent.assistant%2Crun.finished&limit=50')
  expect(events).toEqual([{ seq: 7, eventType: 'agent.assistant', payload: { message: {} }, runId: 'r1', createdAt: 't' }])
})

test('listAllEvents follows next_cursor/has_more on the unified lane', async () => {
  const pages = [
    jsonReply({
      events: [
        { id: 'u1', seq: 1, event_type: 'user.message', payload: { content: [{ type: 'text', text: 'hi' }] }, processed_at: null, created_at: 't' },
        { id: 'e2', seq: 2, event_type: 'agent.assistant', payload: {}, run_id: 'r1', created_at: 't' },
      ],
      has_more: true,
      next_cursor: 'pse1:2',
    }),
    jsonReply({ events: [{ id: 'e4', seq: 4, event_type: 'run.finished', payload: {}, created_at: 't' }], has_more: false, next_cursor: null }),
  ]
  const { calls, client } = harness((_c, i) => pages[Math.min(i, pages.length - 1)]!)
  const all = await client.listAllEvents('a', 's', { pageSize: 2 })
  expect(all.map((e) => e.seq)).toEqual([1, 2, 4])
  expect(all[0]).toMatchObject({ eventType: 'user.message', id: 'u1', processedAt: null })
  expect(calls.length).toBe(2)
  expect(path(calls, 0)).toBe('/agents/a/sessions/s/events?limit=2')
  expect(path(calls, 1)).toBe('/agents/a/sessions/s/events?cursor=pse1%3A2&limit=2')
})

test('listAllEvents starts the unified walk from a saved cursor', async () => {
  const pages = [
    jsonReply({ events: [{ id: 'e3', seq: 3, event_type: 'agent.assistant', payload: {}, created_at: 't' }], has_more: true, next_cursor: 'pse1:3' }),
    jsonReply({ events: [{ id: 'e4', seq: 4, event_type: 'run.finished', payload: {}, created_at: 't' }], has_more: false, next_cursor: null }),
  ]
  const { calls, client } = harness((_c, i) => pages[Math.min(i, pages.length - 1)]!)
  const all = await client.listAllEvents('a', 's', { cursor: 'pse1:2', pageSize: 1 })
  expect(all.map((e) => e.seq)).toEqual([3, 4])
  expect(path(calls, 0)).toBe('/agents/a/sessions/s/events?cursor=pse1%3A2&limit=1')
  expect(path(calls, 1)).toBe('/agents/a/sessions/s/events?cursor=pse1%3A3&limit=1')
})

test('listAllEvents from a cursor does not fall back to the engine-only lane', async () => {
  const { calls, client } = harness(jsonReply({ events: [{ seq: 3, event_type: 'x', payload: {} }, { seq: 4, event_type: 'x', payload: {} }] }))
  const all = await client.listAllEvents('a', 's', { cursor: 'pse1:2', pageSize: 2 })
  expect(all.map((e) => e.seq)).toEqual([3, 4])
  expect(calls.length).toBe(1)
})

test('listAllEvents rejects cursor and after together without a request', async () => {
  const { calls, client } = harness(jsonReply({ events: [] }))
  // @ts-expect-error -- the overloads reject mixing the lanes; this checks the runtime guard for untyped callers
  await expect(client.listAllEvents('a', 's', { cursor: 'pse1:2', after: 2 })).rejects.toThrow(TypeError)
  expect(calls.length).toBe(0)
})

test('listAllEvents falls back to walking `after` on servers without cursor pagination', async () => {
  const pages = [
    jsonReply({ events: [{ seq: 1, event_type: 'x', payload: {} }, { seq: 2, event_type: 'x', payload: {} }] }),
    // The server replays the boundary event; it must not be emitted twice.
    jsonReply({ events: [{ seq: 2, event_type: 'x', payload: {} }, { seq: 3, event_type: 'x', payload: {} }] }),
    jsonReply({ events: [{ seq: 3, event_type: 'x', payload: {} }] }),
  ]
  const { calls, client } = harness((_c, i) => pages[Math.min(i, pages.length - 1)]!)
  const all = await client.listAllEvents('a', 's', { pageSize: 2 })
  expect(all.map((e) => e.seq)).toEqual([1, 2, 3])
  expect(calls.length).toBe(3)
  expect(path(calls, 0)).toBe('/agents/a/sessions/s/events?limit=2')
  expect(path(calls, 1)).toBe('/agents/a/sessions/s/events?after=2&limit=2')
})

test('listEventsPage returns the page with its pagination fields', async () => {
  const { calls, client } = harness(
    jsonReply({ events: [{ seq: 3, event_type: 'agent.assistant', payload: {}, created_at: 't' }], has_more: true, next_cursor: 'pse1:3' }),
  )
  const page = await client.listEventsPage('a', 's', { cursor: 'pse1:1', limit: 1 })
  expect(path(calls)).toBe('/agents/a/sessions/s/events?cursor=pse1%3A1&limit=1')
  expect(page).toEqual({ events: [{ seq: 3, eventType: 'agent.assistant', payload: {}, createdAt: 't' }], hasMore: true, nextCursor: 'pse1:3' })
})

test('listAllEvents stops when the unified cursor fails to advance', async () => {
  const stuck = jsonReply({ events: [{ seq: 2, event_type: 'x', payload: {} }], has_more: true, next_cursor: 'pse1:2' })
  const { calls, client } = harness(() => stuck)
  const all = await client.listAllEvents('a', 's', { pageSize: 1 })
  expect(all.map((e) => e.seq)).toEqual([2]) // the repeated page is not re-appended
  expect(calls.length).toBe(2) // page 1 sets the cursor; page 2 repeats it and the walk stops
})

test('listAllEvents does not switch lanes when pagination fields vanish mid-walk', async () => {
  const pages = [
    jsonReply({ events: [{ seq: 1, event_type: 'x', payload: {} }, { seq: 2, event_type: 'user.message', payload: {} }], has_more: true, next_cursor: 'pse1:2' }),
    jsonReply({ events: [{ seq: 3, event_type: 'x', payload: {} }, { seq: 4, event_type: 'x', payload: {} }] }), // protocol violation: no has_more
  ]
  const { calls, client } = harness((_c, i) => pages[Math.min(i, pages.length - 1)]!)
  const all = await client.listAllEvents('a', 's', { pageSize: 2 })
  expect(all.map((e) => e.seq)).toEqual([1, 2, 3, 4])
  expect(calls.length).toBe(2) // returns what it has instead of continuing on the engine-only lane
})

test('listAllEvents stops instead of spinning when the server ignores `after`', async () => {
  const { calls, client } = harness(jsonReply({ events: [{ seq: 1, event_type: 'x', payload: {} }, { seq: 2, event_type: 'x', payload: {} }] }))
  const all = await client.listAllEvents('a', 's', { pageSize: 2 })
  expect(all.map((e) => e.seq)).toEqual([1, 2])
  expect(calls.length).toBe(2) // the stuck-cursor guard, not an infinite walk
})

test('listAllEvents with explicit `after` keeps the legacy walk and clamps pageSize', async () => {
  const { calls, client } = harness(jsonReply({ events: [] }))
  await client.listAllEvents('a', 's', { after: 0, pageSize: 5000 })
  expect(path(calls)).toBe('/agents/a/sessions/s/events?after=0&limit=500')

  const unified = harness(jsonReply({ events: [] }))
  await unified.client.listAllEvents('a', 's', { pageSize: 5000 })
  expect(path(unified.calls)).toBe('/agents/a/sessions/s/events?limit=500')
})

test('streamEvents parses SSE, skips chat.delta preview frames, and resumes from `after`', async () => {
  const sse =
    'id: 5\ndata: {"seq":5,"eventType":"run.started","payload":{}}\n\n' +
    'event: event_delta\ndata: {"seq":6,"eventType":"chat.delta","payload":{}}\n\n' +
    'id: 7\ndata: {"seq":7,"eventType":"agent.assistant","payload":{}}\n\n'
  const { calls, client } = harness(() => new Response(sse))
  const seen = []
  for await (const e of client.streamEvents('a', 's', { after: 4 })) seen.push(e.seq)
  expect(seen).toEqual([5, 7])
  expect(path(calls)).toBe('/agents/a/sessions/s/events/stream?after=4')
  expect(calls[0]!.headers.Accept).toBe('text/event-stream')
})

test('streamEvents resumes from a unified `cursor` and stamps each event with its resume token', async () => {
  const sse =
    'id: pse1:9\ndata: {"id":"u9","seq":9,"event_type":"user.message","payload":{"content":[{"type":"text","text":"hi"}]},"processed_at":null,"created_at":"t"}\n\n' +
    'id: pse1:10\ndata: {"id":"e10","seq":10,"event_type":"agent.assistant","payload":{},"run_id":"r1","created_at":"t"}\n\n'
  const { calls, client } = harness(() => new Response(sse))
  const seen = []
  for await (const e of client.streamEvents('a', 's', { cursor: 'pse1:8' })) seen.push(e)
  expect(path(calls)).toBe('/agents/a/sessions/s/events/stream?cursor=pse1%3A8')
  expect(seen.map((e) => e.seq)).toEqual([9, 10])
  expect(seen[0]).toMatchObject({ eventType: 'user.message', cursor: 'pse1:9', processedAt: null })
  expect(seen[1]!.cursor).toBe('pse1:10')
})

test('streamEvents drops a replayed boundary event on resume', async () => {
  const sse =
    'id: 5\ndata: {"seq":5,"eventType":"run.started","payload":{}}\n\n' +
    'id: 6\ndata: {"seq":6,"eventType":"run.finished","payload":{"status":"succeeded"}}\n\n'
  const { client } = harness(() => new Response(sse))
  const seen = []
  for await (const e of client.streamEvents('a', 's', { after: 5 })) seen.push(e.seq)
  expect(seen).toEqual([6])
})

test('streamEvents ends quietly when the caller aborts, and throws otherwise', async () => {
  const ctl = new AbortController()
  ctl.abort()
  const { client } = harness(async (call) => {
    if (call.signal?.aborted) throw new DOMException('aborted', 'AbortError')
    return new Response('')
  })
  const seen = []
  for await (const e of client.streamEvents('a', 's', { signal: ctl.signal })) seen.push(e)
  expect(seen).toEqual([])

  const failing = harness({ status: 503, body: 'nope' })
  const err = await rejection(
    (async () => {
      for await (const _ of failing.client.streamEvents('a', 's')) void _
    })(),
  )
  expect(err.status).toBe(503)
})

// ── custom tools / approvals / schedules / wake / exec ─────────────────────

test('custom-tool calls list pending work and resolve a call with an application result', async () => {
  const pending = harness(jsonReply({ custom_tool_calls: [{ call_id: 'ctc_1', status: 'pending' }] }))
  expect(await pending.client.listCustomToolCalls('a', { status: 'pending' })).toEqual([
    { call_id: 'ctc_1', status: 'pending' },
  ])
  expect(path(pending.calls)).toBe('/agents/a/custom_tool_calls?status=pending')

  const resolved = harness(jsonReply({ call_id: 'ctc_1', status: 'pending', signaled: true }))
  const result = await resolved.client.resolveCustomToolCall('a', 'ctc/1', {
    content: [{ type: 'json', value: { price: 42 } }],
    isError: false,
    endTurn: true,
    resolvedBy: 'pricing-service',
  })
  expect(result.signaled).toBe(true)
  expect([resolved.calls[0]!.method, path(resolved.calls)]).toEqual([
    'POST',
    '/agents/a/custom_tool_calls/ctc%2F1/result',
  ])
  expect(JSON.parse(resolved.calls[0]!.body as string)).toEqual({
    content: [{ type: 'json', value: { price: 42 } }],
    is_error: false,
    endTurn: true,
    resolved_by: 'pricing-service',
  })

  const empty = harness(jsonReply({}))
  expect(await empty.client.listCustomToolCalls('a')).toEqual([])
})

test('custom-tool result preserves both input aliases and omits unspecified attribution', async () => {
  const content = [{ type: 'text' as const, text: 'ok' }]
  const fixture = harness(jsonReply({ signaled: true }))

  await fixture.client.resolveCustomToolCall('a', 'call', { content })
  await fixture.client.resolveCustomToolCall('a', 'call', {
    content,
    is_error: false,
    isError: true,
    resolved_by: 'legacy-caller',
    resolvedBy: 'caller',
  })
  await fixture.client.resolveCustomToolCall('a', 'call', {
    content,
    is_error: true,
    resolved_by: 'legacy-caller',
  })

  expect(fixture.calls.map(({ body }) => JSON.parse(body as string))).toEqual([
    { content },
    { content, is_error: false, resolved_by: 'caller' },
    { content, is_error: true, resolved_by: 'legacy-caller' },
  ])
})

test('listApprovals sends status only when supplied', async () => {
  const pending = harness(jsonReply({ approvals: [{ approval_id: 'ap1' }] }))
  await pending.client.listApprovals('a', { status: 'pending' })
  expect(path(pending.calls)).toBe('/agents/a/approvals?status=pending')

  const all = harness(jsonReply({}))
  expect(await all.client.listApprovals('a')).toEqual([])
  expect(path(all.calls)).toBe('/agents/a/approvals')
})

test('resolveApproval posts the decision vocabulary verbatim', async () => {
  const { calls, client } = harness(jsonReply({ resolved: true }))
  await client.resolveApproval('a', 'ap 1', { decision: 'allow-once', resolvedBy: 'u@x' })
  expect(path(calls)).toBe('/agents/a/approvals/ap%201/resolve')
  expect(JSON.parse(calls[0]!.body as string)).toEqual({ decision: 'allow-once', resolvedBy: 'u@x' })
})

test('getSystemPrompt and previewSystemPrompt hit their paths — the preview colon goes RAW', async () => {
  const get = harness(jsonReply({ agent_id: 'a', declaration: { source: 'platform', version: 1 } }))
  await get.client.getSystemPrompt('a')
  expect(path(get.calls)).toBe('/agents/a/system-prompt')

  const preview = harness(jsonReply({ system_prompt: 'x', transcript: [] }))
  const input = {
    config_version: 3,
    now_ms: 1755150000000,
    session_id: 'ses_p',
    model_display: 'probe',
    workspace_dir: '/workspace',
    tool_names: ['read'],
  }
  await preview.client.previewSystemPrompt('a', input)
  // RAW ':' — this family matches the literal colon; the environments family needs %3A instead.
  expect(path(preview.calls)).toBe('/agents/a/system-prompt:preview')
  expect(preview.calls[0]!.method).toBe('POST')
  expect(JSON.parse(preview.calls[0]!.body as string)).toEqual(input)
})

test('upgradeSystemPrompt POSTs the agent-id-suffix verb with a RAW colon and the CAS body', async () => {
  const { calls, client } = harness(jsonReply({ agent_id: 'a', config_version: 4 }))
  await client.upgradeSystemPrompt('a', { expected_config_version: 3 })
  // `{id}:verb` grammar — reachable through the gateway since fix #3387 (2026-08-14).
  expect(path(calls)).toBe('/agents/a:upgrade-system-prompt')
  expect(calls[0]!.method).toBe('POST')
  expect(JSON.parse(calls[0]!.body as string)).toEqual({ expected_config_version: 3 })

  const pinned = harness(jsonReply({ agent_id: 'a', config_version: 5 }))
  await pinned.client.upgradeSystemPrompt('a', { expected_config_version: 4, template_version: 2 })
  expect(JSON.parse(pinned.calls[0]!.body as string)).toEqual({ expected_config_version: 4, template_version: 2 })
})

/** The projection every artifact test answers for the selector-derivation GET. */
const AGENT_PROJECTION = { agent_id: 'a', ownership: { owner_uid: 'u1', org_id: 'o1' } }

test('artifact methods derive owner_uid/org_id from the projection ONCE and cache them', async () => {
  const { calls, client } = harness((call) =>
    call.url.endsWith('/agents/a')
      ? jsonReply(AGENT_PROJECTION)
      : jsonReply({ artifacts: [], page: 1, has_more: false }),
  )
  const page = await client.listArtifacts('a')
  expect(page.artifacts).toEqual([])
  expect(page.has_more).toBe(false)
  // Call 0 is the projection fetch the selectors come from; call 1 carries both of them.
  expect(path(calls, 0)).toBe('/agents/a')
  expect(path(calls, 1)).toBe('/agents/a/artifacts?owner_uid=u1&org_id=o1')

  await client.listArtifacts('a', {
    page: 2,
    limit: 10,
    sessionId: 's1',
    sourcePath: '/workspace/r.md',
    createdBefore: '2026-08-14T00:00:00Z',
  })
  // The ownership cache held: three calls total, not four.
  expect(calls.length).toBe(3)
  expect(path(calls, 2)).toBe(
    '/agents/a/artifacts?owner_uid=u1&org_id=o1&page=2&limit=10&session_id=s1&source_path=%2Fworkspace%2Fr.md&created_before=2026-08-14T00%3A00%3A00Z',
  )
})

test('getArtifact / downloadArtifact / deleteArtifact carry the selectors — download keeps a RAW colon', async () => {
  const { calls, client } = harness((call) =>
    call.url.endsWith('/agents/a')
      ? jsonReply(AGENT_PROJECTION)
      : jsonReply({ artifact_id: 'art_1', url: 'https://x.invalid/a' }),
  )
  await client.getArtifact('a', 'art_1')
  await client.downloadArtifact('a', 'art_1')
  await client.deleteArtifact('a', 'art_1')
  expect(path(calls, 1)).toBe('/agents/a/artifacts/art_1?owner_uid=u1&org_id=o1')
  expect(path(calls, 2)).toBe('/agents/a/artifacts/art_1:download?owner_uid=u1&org_id=o1')
  expect(calls[2]!.method).toBe('POST')
  expect(path(calls, 3)).toBe('/agents/a/artifacts/art_1?owner_uid=u1&org_id=o1')
  expect(calls[3]!.method).toBe('DELETE')
})

test('a projection without ownership is a loud ownership_unavailable, not a selector-less 400', async () => {
  const { client } = harness(jsonReply({ agent_id: 'a' }))
  const err = await rejection(client.listArtifacts('a'))
  expect(err.type).toBe('ownership_unavailable')
  expect(err.status).toBe(500)
})

test('schedule CRUD hits the documented paths', async () => {
  const listed = harness(jsonReply({ schedules: [{ scheduleId: 'sc1' }] }))
  expect(await listed.client.listSchedules('a')).toEqual([{ scheduleId: 'sc1' }])
  expect(path(listed.calls)).toBe('/agents/a/schedules')

  const created = harness(jsonReply({ schedule_name: 'cron/c/a/sc1' }))
  await created.client.createSchedule(
    'a',
    { schedule_id: 'sc1', schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'Asia/Singapore' }, payload: { kind: 'agentTurn' } },
    'idem',
  )
  expect([created.calls[0]!.method, path(created.calls)]).toEqual(['POST', '/agents/a/schedules'])
  expect(created.calls[0]!.headers['Idempotency-Key']).toBe('idem')

  const got = harness(jsonReply({ scheduleId: 'sc1', computerId: 'c', agentId: 'a' }))
  expect((await got.client.getSchedule('a', 'sc1')).scheduleId).toBe('sc1')

  const deleted = harness({ status: 204 })
  await expect(deleted.client.deleteSchedule('a', 'sc1')).resolves.toBeUndefined()
  expect([deleted.calls[0]!.method, path(deleted.calls)]).toEqual(['DELETE', '/agents/a/schedules/sc1'])

  const triggered = harness(jsonReply({ schedule_name: 'cron/c/a/sc1', triggered: true }))
  expect(await triggered.client.triggerSchedule('a', 'sc1')).toEqual({ schedule_name: 'cron/c/a/sc1', triggered: true })
  expect(path(triggered.calls)).toBe('/agents/a/schedules/sc1/trigger')

  const runs = harness(jsonReply({ runs: [{ run_id: 'r1' }] }))
  await runs.client.listScheduleRuns('a', 'sc1', { limit: 5 })
  expect(path(runs.calls)).toBe('/agents/a/schedules/sc1/runs?limit=5')
})

test('updateSchedule STRIPS every field a getSchedule() body carries and the PUT refuses', async () => {
  const { calls, client } = harness(jsonReply({ scheduleId: 'sc1' }))
  // A JavaScript caller round-tripping a getSchedule() result verbatim. The types say `never`,
  // but only the strip protects an untyped caller — and staging refuses these six for three
  // different reasons: sessionTarget is `immutable`, execution/originMetadata/contextSnapshot/
  // creatorPrincipalRef are `server-derived`, and scheduleSpec is accepted then SILENTLY IGNORED
  // (a 200 that drops the cadence change is worse than the 400s).
  const roundTripped = {
    enabled: false,
    schedule: { kind: 'cron', expr: '30 9 * * *' },
    sessionTarget: 'isolated',
    scheduleSpec: { timezoneName: 'Asia/Singapore', cronExpressions: ['0 9 * * *'] },
    execution: { kind: 'isolated' },
    originMetadata: { kind: 'management' },
    contextSnapshot: [],
    creatorPrincipalRef: 'someone',
  } as unknown as ScheduleUpdate
  await client.updateSchedule('a', 'sc1', roundTripped)
  expect([calls[0]!.method, path(calls)]).toEqual(['PUT', '/agents/a/schedules/sc1'])
  // `schedule` survives: it is the INPUT vocabulary, and the only one that actually applies.
  expect(JSON.parse(calls[0]!.body as string)).toEqual({
    enabled: false,
    schedule: { kind: 'cron', expr: '30 9 * * *' },
  })
})

test('wake and exec post their documented bodies', async () => {
  const woken = harness(jsonReply({ mode: 'now', queued: true, triggered: true }))
  expect(await woken.client.wake('a', { text: 'check email', mode: 'now' })).toEqual({ mode: 'now', queued: true, triggered: true })
  expect(path(woken.calls)).toBe('/agents/a/wake')

  const ran = harness(jsonReply({ exit_code: 1, stdout: '', stderr: 'boom' }))
  const res = await ran.client.exec('a', ['bash', '-lc', 'false'])
  expect(res.exit_code).toBe(1) // a failed command RESOLVES; it does not reject
  expect(path(ran.calls)).toBe('/agents/a/exec')
  expect(JSON.parse(ran.calls[0]!.body as string)).toEqual({ args: ['bash', '-lc', 'false'] })
})

/** A stub sandbox: answers each exec call and keeps the argv it was given. */
function sandbox(reply: (args: string[], n: number) => { exit_code: number; stdout?: string; stderr?: string }) {
  const argv: string[][] = []
  const h = harness((rec) => {
    const args = (JSON.parse(rec.body as string) as { args: string[] }).args
    argv.push(args)
    return jsonReply({ stdout: '', stderr: '', ...reply(args, argv.length - 1) })
  })
  return { ...h, argv }
}

const sha256Hex = async (data: Uint8Array): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data as BufferSource)), (b) => b.toString(16).padStart(2, '0')).join('')

test('uploadFile outside /workspace sends base64 chunks through exec, verifies the checksum, then moves the file into place', async () => {
  const data = new Uint8Array(150_000).map((_, i) => (i * 31 + 7) % 256)
  const box = sandbox((args) => (args[2]!.includes('realpath') ? { exit_code: 0, stdout: '/tmp/input/a.bin\n' } : { exit_code: 0 }))

  const result = await box.client.uploadFile('a', '/tmp/input/a.bin', data)

  expect(result).toEqual({ path: '/tmp/input/a.bin', size: 150_000, sha256: await sha256Hex(data) })
  expect(box.calls.every((call) => call.url.endsWith('/agents/a/exec'))).toBe(true)
  // create, three chunks (72,000 bytes each at most), finalize
  expect(box.argv).toHaveLength(5)
  const partial = box.argv[0]![4]!
  expect(partial).toMatch(/^\/tmp\/input\/a\.bin\.upload-[0-9a-f-]{36}$/)
  const chunks = box.argv.slice(1, 4)
  for (const chunk of chunks) {
    expect(chunk.slice(0, 2)).toEqual(['bash', '-c'])
    expect(chunk[4]).toBe(partial)
    expect(chunk[5]!.length).toBeLessThanOrEqual(96_000) // one argv string stays under the 128 KiB cap
  }
  const sent = Uint8Array.from(atob(chunks.map((chunk) => chunk[5]).join('')), (ch) => ch.charCodeAt(0))
  expect(sent).toEqual(data)
  expect(box.argv[4]!.slice(4)).toEqual([partial, '/tmp/input/a.bin', result.sha256])
})

test('uploadFile outside /workspace writes a string as UTF-8 and an empty file with no chunk calls', async () => {
  const text = sandbox(() => ({ exit_code: 0, stdout: '/tmp/note.txt\n' }))
  const written = await text.client.uploadFile('a', '/tmp/note.txt', 'héllo')
  expect(written.size).toBe(6)
  expect(atob(text.argv[1]![5]!)).toBe(String.fromCharCode(...new TextEncoder().encode('héllo')))

  const empty = sandbox(() => ({ exit_code: 0, stdout: '/tmp/empty\n' }))
  expect((await empty.client.uploadFile('a', '/tmp/empty', new Uint8Array())).size).toBe(0)
  expect(empty.argv).toHaveLength(2) // create, finalize
})

test('uploadFile outside /workspace rejects and removes the partial file when a sandbox command fails', async () => {
  const box = sandbox((args) => (args[2]?.includes('sha256sum') ? { exit_code: 3, stderr: 'checksum mismatch: got 00\n' } : { exit_code: 0 }))

  await expect(box.client.uploadFile('a', '/tmp/a.txt', 'x')).rejects.toThrow('uploadFile: sandbox command exited 3: checksum mismatch: got 00')

  const partial = box.argv[0]![4]!
  expect(box.argv.at(-1)).toEqual(['rm', '-f', partial])
  await expect(box.client.uploadFile('a', '', 'x')).rejects.toThrow('path is required')
})

const STORAGE_URL = 'https://storage.test/files/f1?X-Amz-Signature=sekret'

/** A stub Files API plus storage. `override` answers a step instead of the normal reply. */
function filesApi(override: (step: string, call: Recorded) => Reply | Response | undefined = () => undefined) {
  const steps: string[] = []
  const h = harness((rec) => {
    const step = `${rec.method} ${rec.url === STORAGE_URL ? 'storage' : rec.url.slice(BASE.length)}`
    steps.push(step)
    const custom = override(step, rec)
    if (custom) return custom
    if (step === 'POST /files') {
      return { status: 201, body: JSON.stringify({ file_id: 'file_1', upload: { url: STORAGE_URL, method: 'PUT', headers: { 'x-amz-checksum-sha256': 'c2lnbmVk' } } }) }
    }
    if (step === 'POST /agents/a/files%3Aimport') {
      const { file_id, path: target } = JSON.parse(rec.body as string) as { file_id: string; path: string }
      const declared = JSON.parse(h.calls[0]!.body as string) as { size: number; sha256: string }
      return jsonReply({ file_id, path: target, size: declared.size, sha256: declared.sha256 })
    }
    return {}
  })
  return { ...h, steps }
}

const FILES_STEPS = ['POST /files', 'PUT storage', 'POST /files/file_1%3Acomplete', 'POST /agents/a/files%3Aimport', 'POST /files/file_1/delete']

test('uploadFile under /workspace creates, PUTs, completes, imports and deletes, and keeps the API key off storage', async () => {
  const api = filesApi()
  // A view into a larger buffer: only the view's own bytes may be sent.
  const data = new Uint8Array(200_000).map((_, i) => (i * 31 + 7) % 256).subarray(10, 150_010)

  const result = await api.client.uploadFile('a', 'input/a.bin', data)

  const sha256 = await sha256Hex(data)
  expect(result).toEqual({ path: '/workspace/input/a.bin', size: 150_000, sha256 })
  expect(api.steps).toEqual(FILES_STEPS)
  const [create, put, complete, imported, deleted] = api.calls as [Recorded, Recorded, Recorded, Recorded, Recorded]
  expect(JSON.parse(create.body as string)).toEqual({ filename: 'upload.bin', size: 150_000, sha256 })
  expect(put.headers).toEqual({ 'x-amz-checksum-sha256': 'c2lnbmVk' })
  const body = put.body as Blob
  expect(new Uint8Array(await body.arrayBuffer())).toEqual(data)
  expect(body.type).toBe('') // a type would add a Content-Type header the caller did not choose
  // Several chunks, not one, so Node's fetch can refresh its 300 s header timeout while writing.
  const reader = body.stream().getReader()
  expect((await reader.read()).value!.length).toBe(65_536)
  await reader.cancel()
  expect(JSON.parse(imported.body as string)).toEqual({ file_id: 'file_1', path: '/workspace/input/a.bin' })
  for (const call of [create, complete, imported, deleted]) expect(call.headers.Authorization).toBe(`Bearer ${KEY}`)
  expect(deleted.signal).toBeInstanceOf(AbortSignal)
})

test('uploadFile accepts every content type under /workspace, and still PUTs an empty file', async () => {
  const bytes = new TextEncoder().encode('héllo')
  for (const content of ['héllo', new Blob([bytes]), bytes.buffer as ArrayBuffer, bytes]) {
    const api = filesApi()
    expect((await api.client.uploadFile('a', '/workspace/note.txt', content)).size).toBe(6)
    expect(new Uint8Array(await (api.calls[1]!.body as Blob).arrayBuffer())).toEqual(bytes)
  }
  const empty = filesApi()
  expect((await empty.client.uploadFile('a', 'empty', '')).size).toBe(0)
  expect(empty.steps).toEqual(FILES_STEPS)
  expect((empty.calls[1]!.body as Blob).size).toBe(0)
})

test('uploadFile routes by path prefix alone and leaves the rest of the path to the server', async () => {
  for (const [given, sent] of [['a/../b', '/workspace/a/../b'], ['../tmp/a', '/workspace/../tmp/a'], ['/workspace/d/', '/workspace/d/']] as const) {
    const api = filesApi()
    await api.client.uploadFile('a', given, 'x')
    expect(JSON.parse(api.calls[3]!.body as string).path).toBe(sent)
  }
  for (const outside of ['/tmp/a', '/workspace2/a']) {
    const box = sandbox(() => ({ exit_code: 0, stdout: `${outside}\n` }))
    await box.client.uploadFile('a', outside, 'x')
    expect(box.calls.every((call) => call.url.endsWith('/agents/a/exec'))).toBe(true)
  }
})

test('uploadFile reports the failing step, deletes the stored file and never falls back to exec', async () => {
  for (const [index, step] of FILES_STEPS.slice(0, 4).entries()) {
    const api = filesApi((current) => current === step
      ? { status: 409, body: step === 'PUT storage' ? '<Error><Code>refused</Code></Error>' : JSON.stringify({ error: { type: 'refused', message: 'no' } }) }
      : undefined)
    const error = await rejection(api.client.uploadFile('a', 'a.txt', 'x'))
    expect(error).toBeInstanceOf(ZooworkError)
    expect([error.status, error.type]).toEqual([409, 'refused'])
    // Nothing to delete when the create itself was refused.
    expect(api.steps).toEqual([...FILES_STEPS.slice(0, index + 1), ...(index === 0 ? [] : FILES_STEPS.slice(4))])
  }
})

test('uploadFile keeps the outcome when the delete fails', async () => {
  const failDelete = (step: string): Reply | undefined => (step === FILES_STEPS[4] ? { status: 500, body: 'cleanup' } : undefined)
  expect((await filesApi(failDelete).client.uploadFile('a', 'a.txt', 'x')).path).toBe('/workspace/a.txt')
  const both = filesApi((step) => (step === FILES_STEPS[2] ? { status: 422, body: '{"error":{"type":"checksum_mismatch"}}' } : failDelete(step)))
  expect((await rejection(both.client.uploadFile('a', 'a.txt', 'x'))).type).toBe('checksum_mismatch')
})

test('uploadFile errors never carry the signed URL', async () => {
  const everything = (error: Error): string => `${error.stack} ${JSON.stringify({ ...error })} ${String(error.cause)}`
  const refused = filesApi((step) => (step === 'PUT storage' ? { status: 403, body: `<Error><Code>AccessDenied</Code><Resource>${STORAGE_URL}</Resource></Error>` } : undefined))
  const denied = await rejection(refused.client.uploadFile('a', 'a.txt', 'x'))
  expect(denied.message).toBe('uploadFile: storage answered HTTP 403 AccessDenied')
  expect(everything(denied)).not.toContain('sekret')

  // The status arrives, then reading the body fails with an error that quotes the URL.
  const unreadable = (status: number) => filesApi((step) => (step === 'PUT storage'
    ? new Response(new ReadableStream({ start: (c) => c.error(new Error(`reading ${STORAGE_URL} failed`)) }), { status })
    : undefined))
  const cut = unreadable(403)
  const unread = await rejection(cut.client.uploadFile('a', 'a.txt', 'x'))
  expect([unread.name, unread.status]).toEqual(['ZooworkError', 403])
  expect(everything(unread)).not.toContain('sekret')
  expect(cut.steps).toEqual([FILES_STEPS[0], FILES_STEPS[1], FILES_STEPS[4]])
  const accepted = unreadable(200)
  await accepted.client.uploadFile('a', 'a.txt', 'x')
  expect(accepted.steps).toEqual(FILES_STEPS)

  const broken = filesApi((step) => {
    if (step === 'PUT storage') throw Object.assign(new TypeError(`request to ${STORAGE_URL} failed`), { cause: { code: 'ECONNRESET' } })
    return undefined
  })
  const lost = await rejection(broken.client.uploadFile('a', 'a.txt', 'x'))
  expect(lost.message).toBe('uploadFile: could not send the file to storage (ECONNRESET)')
  expect(everything(lost)).not.toContain('sekret')
  expect(broken.steps.at(-1)).toBe(FILES_STEPS[4])
})

// ── environments ───────────────────────────────────────────────────────────

test('environment reads and creates hit the documented paths', async () => {
  const listed = harness(jsonReply({ environments: [{ environment_id: 'env1' }] }))
  await listed.client.listEnvironments({ page: 3 })
  expect(path(listed.calls)).toBe('/environments?page=3')

  const got = harness(jsonReply({ environment_id: 'env1' }))
  await got.client.getEnvironment('env 1')
  expect(path(got.calls)).toBe('/environments/env%201')

  const created = harness(jsonReply({ environment_id: 'env1' }))
  const input = { resource: { name: 'e', config: { packages: { apt: ['jq'] } } }, ownership: { owner_uid: 'u', org_id: 'o' } }
  await created.client.createEnvironment(input, 'idem')
  expect([created.calls[0]!.method, path(created.calls)]).toEqual(['POST', '/environments'])
  expect(JSON.parse(created.calls[0]!.body as string)).toEqual(input)

  const version = harness(jsonReply({ environment_id: 'env1', version: 2 }))
  await version.client.createEnvironmentVersion('env1', { build: { script: 'make' } })
  expect(path(version.calls)).toBe('/environments/env1/versions')
  expect(JSON.parse(version.calls[0]!.body as string)).toEqual({ resource: { config: { build: { script: 'make' } } } })

  const read = harness(jsonReply({ version: 2, state: 'ready' }))
  await read.client.getEnvironmentVersion('env1', 2)
  expect(path(read.calls)).toBe('/environments/env1/versions/2')
})

test('archiveEnvironment percent-encodes the colon — a raw ":" is a 404 on the engine', async () => {
  const { calls, client } = harness(jsonReply({ environment_id: 'env1', state: 'archived' }))
  await client.archiveEnvironment('env1')
  expect(path(calls)).toBe('/environments/env1%3Aarchive')
  expect(calls[0]!.url).not.toContain('env1:archive')
  expect(calls[0]!.method).toBe('POST')
})

// ── error envelope ─────────────────────────────────────────────────────────

test('an API error envelope becomes a ZooworkError carrying status, type and message', async () => {
  const { client } = harness({ status: 409, body: JSON.stringify({ error: { type: 'agent_not_running', message: 'agent is not running' } }) })
  const err = await rejection(client.createSession('a', {}))
  expect(err).toBeInstanceOf(ZooworkError)
  expect([err.status, err.type, err.message]).toEqual([409, 'agent_not_running', 'agent is not running'])
})

// The edge replaces an origin 502/504 body wholesale with a branded HTML page (observed
// 2026-08-30 on both deployments): no JSON envelope reaches the client, and content-type +
// raw body + `cf-ray` are the only diagnostics left. The SDK must keep all three — dropping
// them is what reduced a reproducible server bug to "HTTP 502, type: undefined".
test('a non-JSON error body names status, content-type and ray id, and keeps the evidence', async () => {
  const page = '<!DOCTYPE html><html>bad gateway</html>'
  const { client } = harness(
    () =>
      new Response(page, {
        status: 502,
        headers: { 'content-type': 'text/html; charset=UTF-8', 'cf-ray': '999aabbccddee-SJC' },
      }),
  )
  const err = await rejection(client.getAgent('a'))
  expect([err.status, err.type, err.message]).toEqual([
    502,
    undefined,
    'HTTP 502 (text/html; charset=UTF-8) [cf-ray 999aabbccddee-SJC]',
  ])
  expect(err.contentType).toBe('text/html; charset=UTF-8')
  expect(err.cfRay).toBe('999aabbccddee-SJC')
  expect(err.bodySnippet).toBe(page)
  expect(err.retryable).toBe(true)
})

test('an envelope request_id is kept, and a 4xx is not retryable', async () => {
  const { client } = harness({
    status: 409,
    body: JSON.stringify({ error: { type: 'agent_not_running', message: 'agent is not running', request_id: 'req-1' } }),
  })
  const err = await rejection(client.createSession('a', {}))
  expect([err.requestId, err.retryable]).toEqual(['req-1', false])
})

test('bodySnippet is bounded even when the error page is not', async () => {
  const { client } = harness({ status: 502, body: 'x'.repeat(5000) })
  const err = await rejection(client.getAgent('a'))
  expect(err.bodySnippet!.length).toBe(600)
})

// The agents family may send `detail` as an object; stringifying it made the message the
// literal `[object Object]`. It now falls through to the status line and stays in bodySnippet.
test('a structured detail object never stringifies into the message', async () => {
  const { client } = harness(
    () =>
      new Response(JSON.stringify({ code: 'service_api.invalid', detail: { field: 'x' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
  )
  const err = await rejection(client.getAgent('a'))
  expect([err.type, err.message]).toEqual(['service_api.invalid', 'HTTP 400 (application/json)'])
  expect(err.bodySnippet).toContain('"field":"x"')
})

test('a non-ok events stream raises the same enriched envelope as the JSON path', async () => {
  const { client } = harness(
    () => new Response('<html>bad gateway</html>', { status: 502, headers: { 'cf-ray': 'ray-2', 'content-type': 'text/html' } }),
  )
  const err = await rejection(
    (async () => {
      for await (const ev of client.streamEvents('a', 's')) void ev
    })(),
  )
  expect([err.status, err.cfRay, err.retryable]).toEqual([502, 'ray-2', true])
})

test('the multipart path raises the same envelope as the JSON path', async () => {
  const { client } = harness({
    status: 400,
    body: JSON.stringify({ error: { type: 'invalid_skill_package', message: "top-level directory 'x' must match SKILL.md name 'y'" } }),
  })
  const err = await rejection(client.uploadSkill(new Uint8Array([1]), { scope: 'org' }))
  expect([err.status, err.type]).toEqual([400, 'invalid_skill_package'])
  expect(err.message).toContain('must match SKILL.md name')
})

test('a 200 whose body is not JSON is an error, not a silent empty object', async () => {
  const { client } = harness({ status: 200, body: 'not json at all' })
  const err = await rejection(client.getAgent('a'))
  expect(err.status).toBe(200)
  expect(err.message).toBe('non-JSON response: /agents/a')
})

// ── channels ───────────────────────────────────────────────────────────────

test('listChannels GETs the collection and unwraps { channels }', async () => {
  const { calls, client } = harness(jsonReply({ channels: [{ platform: 'feishu', account: 'default' }] }))
  const channels = await client.listChannels('a')
  expect([calls[0]!.method, path(calls)]).toEqual(['GET', '/agents/a/channels'])
  expect(channels).toEqual([{ platform: 'feishu', account: 'default' }])

  const empty = harness(jsonReply({}))
  expect(await empty.client.listChannels('a')).toEqual([])
})

test('addChannel POSTs the input verbatim to the collection', async () => {
  const { calls, client } = harness(jsonReply({ platform: 'feishu', account: 'default' }))
  await client.addChannel('a', { platform: 'feishu', config: { app_id: 'x', app_secret: 'y' } })
  expect([calls[0]!.method, path(calls)]).toEqual(['POST', '/agents/a/channels'])
  expect(JSON.parse(calls[0]!.body as string)).toEqual({
    platform: 'feishu',
    config: { app_id: 'x', app_secret: 'y' },
  })
})

test('channel inputs carry the interaction settings and the read types them', async () => {
  const settings = { config_version: 3, allow_from: ['ou_1'], group_allow_from: [], require_mention: true, supports_topic_followup: true, apply_state: 'applied' as const }
  const upd = harness(jsonReply({ channel_id: 'ch_1', platform: 'feishu', account: 'default', interaction_settings: settings }))
  const channel = await upd.client.updateChannel('a', 'feishu', { allow_from: ['ou_1'], require_mention: true, topic_followup: 'auto', expected_config_version: 3 })
  expect(JSON.parse(upd.calls[0]!.body as string)).toEqual({ allow_from: ['ou_1'], require_mention: true, topic_followup: 'auto', expected_config_version: 3 })
  expect(channel.channel_id).toBe('ch_1')
  expect(channel.interaction_settings?.config_version).toBe(3)
  const add = harness(jsonReply({ platform: 'feishu', account: 'default' }))
  await add.client.addChannel('a', { platform: 'feishu', group_policy: 'allowlist', group_allow_from: ['oc_1'], config: { replyInThread: 'disabled' } })
  expect(JSON.parse(add.calls[0]!.body as string)).toMatchObject({ group_allow_from: ['oc_1'], config: { replyInThread: 'disabled' } })
  // @ts-expect-error topic_followup takes 'auto' or 'require_mention'
  const bad: UpdateChannelInput = { topic_followup: 'always' }
  void bad
})

test('updateChannel and removeChannel POST platform actions; platform is URL-encoded', async () => {
  const upd = harness(jsonReply({ platform: 'feishu', account: 'default', enabled: false }))
  await upd.client.updateChannel('a', 'feishu', { enabled: false })
  expect([upd.calls[0]!.method, path(upd.calls)]).toEqual(['POST', '/agents/a/channels/feishu/update'])
  expect(JSON.parse(upd.calls[0]!.body as string)).toEqual({ enabled: false })

  // No input still POSTs a JSON object — the route validates a body, `undefined` would 400.
  const bare = harness(jsonReply({ platform: 'feishu', account: 'default' }))
  await bare.client.updateChannel('a', 'we com')
  expect(path(bare.calls)).toBe('/agents/a/channels/we%20com/update')
  expect(JSON.parse(bare.calls[0]!.body as string)).toEqual({})

  const rem = harness(jsonReply({ ok: true }))
  await rem.client.removeChannel('a', 'feishu')
  expect([rem.calls[0]!.method, path(rem.calls)]).toEqual(['POST', '/agents/a/channels/feishu/remove'])
  // account is sent explicitly so the wire shows what the server would have defaulted to.
  expect(JSON.parse(rem.calls[0]!.body as string)).toEqual({ account: 'default' })

  const remNamed = harness(jsonReply({ ok: true }))
  await remNamed.client.removeChannel('a', 'feishu', { account: 'sales' })
  expect(JSON.parse(remNamed.calls[0]!.body as string)).toEqual({ account: 'sales' })
})

test('addChannel accepts every bindable platform without a cast', async () => {
  // ChannelPlatform is a union widened with (string & {}), so a known platform is checked and an
  // unreleased one still compiles. Both halves matter: narrowing to a closed union would make a
  // newly supported platform a breaking change.
  const { calls, client } = harness(jsonReply({ platform: 'slack', account: 'default' }))
  for (const platform of ['feishu', 'slack', 'wecom', 'dingtalk-connector'] as const) {
    await client.addChannel('a', { platform })
  }
  await client.addChannel('a', { platform: 'a-platform-that-ships-later' })
  expect(calls.map((c) => JSON.parse(c.body as string).platform)).toEqual([
    'feishu',
    'slack',
    'wecom',
    'dingtalk-connector',
    'a-platform-that-ships-later',
  ])
})

test('Feishu setup / poll / cancel hit the setup routes with session_id in the query', async () => {
  const setup = harness(jsonReply({ session_id: 's1', verification_uri_complete: 'https://x', expires_in: 600 }))
  const session = await setup.client.startFeishuSetup('a')
  expect([setup.calls[0]!.method, path(setup.calls)]).toEqual(['POST', '/agents/a/channels/feishu/setup'])
  expect(JSON.parse(setup.calls[0]!.body as string)).toEqual({})
  expect(session.session_id).toBe('s1')

  const branded = harness(jsonReply({ session_id: 's1', verification_uri_complete: 'https://x', expires_in: 600 }))
  await branded.client.startFeishuSetup('a', {
    brand: 'lark', dm_policy: 'contacts', permission_admin_enabled: true,
  })
  expect(JSON.parse(branded.calls[0]!.body as string)).toEqual({
    brand: 'lark', dm_policy: 'contacts', permission_admin_enabled: true,
  })

  const poll = harness(jsonReply({ status: 'pending' }))
  await poll.client.pollFeishuSetup('a', 's 1')
  expect([poll.calls[0]!.method, path(poll.calls)]).toEqual(['GET', '/agents/a/channels/feishu/poll?session_id=s+1'])

  const cancel = harness(jsonReply({ ok: true }))
  await cancel.client.cancelFeishuSetup('a', 's1')
  expect([cancel.calls[0]!.method, path(cancel.calls)]).toEqual([
    'POST',
    '/agents/a/channels/feishu/setup/cancel?session_id=s1',
  ])
})

test('the guided setup routes are per platform, and the Feishu spellings delegate to them', async () => {
  // wecom/weixin answer `qrcode_url` and no poll_interval — staging 2026-08-28.
  const wecom = harness(jsonReply({ session_id: 's1', qrcode_url: 'https://work.weixin.qq.com/ai/qc/c?s=x', expires_in: 300 }))
  const session = await wecom.client.startChannelSetup('a', 'wecom', { account: 'agt-1' })
  expect([wecom.calls[0]!.method, path(wecom.calls)]).toEqual(['POST', '/agents/a/channels/wecom/setup'])
  expect(JSON.parse(wecom.calls[0]!.body as string)).toEqual({ account: 'agt-1' })
  expect([session.qrcode_url, session.verification_uri_complete]).toEqual([
    'https://work.weixin.qq.com/ai/qc/c?s=x',
    undefined,
  ])

  const weixin = harness(jsonReply({ status: 'pending' }))
  await weixin.client.pollChannelSetup('a', 'weixin', 's 1')
  expect([weixin.calls[0]!.method, path(weixin.calls)]).toEqual(['GET', '/agents/a/channels/weixin/poll?session_id=s+1'])

  const cancel = harness(jsonReply({ ok: true }))
  await cancel.client.cancelChannelSetup('a', 'weixin', 's1')
  expect(path(cancel.calls)).toBe('/agents/a/channels/weixin/setup/cancel?session_id=s1')

  // The 0.3.x–0.4.x spellings are the same calls with the platform filled in.
  const legacy = harness(jsonReply({ session_id: 's1', verification_uri_complete: 'https://x', expires_in: 600 }))
  await legacy.client.startFeishuSetup('a', { brand: 'lark' })
  expect(path(legacy.calls)).toBe('/agents/a/channels/feishu/setup')
  expect(JSON.parse(legacy.calls[0]!.body as string)).toEqual({ brand: 'lark' })
})

test('waitForChannelSetup polls the platform it was given, and a vanished session throws its own 404', async () => {
  const { calls, client } = harness(jsonReply({ status: 'success', channel_configured: true }))
  const done = await client.waitForChannelSetup('a', 'wecom', 's1')
  expect(done.status).toBe('success')
  expect(path(calls)).toBe('/agents/a/channels/wecom/poll?session_id=s1')

  // wecom/weixin never send poll_interval, so the local 5s fallback paces the loop: a 100ms
  // budget cannot fit that sleep and the helper times out instead of sleeping five seconds.
  const pending = harness(jsonReply({ status: 'pending' }))
  const slow = await rejection(pending.client.waitForChannelSetup('a', 'wecom', 's1', { timeoutMs: 100 }))
  expect([slow.status, slow.type, slow.retryable]).toEqual([408, 'timeout', false])
  expect(slow.message).toContain('wecom setup session')

  const gone = harness({
    status: 404,
    body: JSON.stringify({ code: 'channel.weixin_session_not_found', detail: 'Setup session not found' }),
  })
  const err = await rejection(gone.client.waitForChannelSetup('a', 'weixin', 's1'))
  expect([err.status, err.type]).toEqual([404, 'channel.weixin_session_not_found'])
})

// ── waitForFeishuSetup ─────────────────────────────────────────────────────

test('waitForFeishuSetup polls until a terminal status and returns it (denied included)', async () => {
  const pages = [
    jsonReply({ status: 'pending', poll_interval: 0.01 }),
    jsonReply({ status: 'scanned', poll_interval: 0.01 }), // unknown status → still in flight
    jsonReply({ status: 'success', channel_configured: true }),
  ]
  const seen: string[] = []
  const { calls, client } = harness((_c, i) => pages[Math.min(i, pages.length - 1)]!)
  const done = await client.waitForFeishuSetup('a', 's1', { onPoll: (p) => seen.push(p.status) })
  expect(done.status).toBe('success')
  expect(seen).toEqual(['pending', 'scanned', 'success'])
  expect(calls.length).toBe(3)
  expect(path(calls)).toBe('/agents/a/channels/feishu/poll?session_id=s1')

  // 'denied' is an outcome, not an exception.
  const denied = harness(jsonReply({ status: 'denied' }))
  const result = await denied.client.waitForFeishuSetup('a', 's1')
  expect(result.status).toBe('denied')
})

test('waitForFeishuSetup surfaces a vanished session as its own 404, not as a terminal status', async () => {
  // Cancelling (or, possibly, outliving expires_in) makes the session 404 rather than report
  // status:'expired'. The helper must not swallow that into a fake outcome — staging 2026-08-25.
  const { client } = harness({
    status: 404,
    body: JSON.stringify({ code: 'channel.feishu_session_not_found', detail: 'Setup session not found' }),
  })
  const err = await rejection(client.waitForFeishuSetup('a', 's1'))
  expect([err.status, err.type]).toEqual([404, 'channel.feishu_session_not_found'])
})

test('waitForFeishuSetup throws 408/timeout while pending, 0/aborted on a pre-aborted signal', async () => {
  // First poll answers pending with a 5s suggested interval; a 100ms budget cannot fit the
  // next sleep, so the helper throws timeout WITHOUT sleeping five seconds first.
  const { client } = harness(jsonReply({ status: 'pending', poll_interval: 5 }))
  const err = await rejection(client.waitForFeishuSetup('a', 's1', { timeoutMs: 100 }))
  expect([err.status, err.type]).toEqual([408, 'timeout'])
  expect(err.message).toContain("still 'pending'")

  const aborted = harness(jsonReply({ status: 'pending' }))
  const ctl = new AbortController()
  ctl.abort()
  const abortErr = await rejection(aborted.client.waitForFeishuSetup('a', 's1', { signal: ctl.signal }))
  expect([abortErr.status, abortErr.type]).toEqual([0, 'aborted'])
  expect(aborted.calls.length).toBe(0)
})
