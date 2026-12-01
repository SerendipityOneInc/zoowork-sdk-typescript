import { expect, expectTypeOf, test } from 'vitest'
import {
  createZooworkClient, draftUpdate, SESSION_EVENT_TYPES, ZooworkError,
  type ArtifactPublishDetails, type ArtifactPublishReceipt, type ArtifactRecord, type SessionArtifactRef, type SessionEvent,
} from './index.js'

const baseUrl = 'https://sdk-contract.test/service/v1'
const ownership = { owner_uid: 'test owner', org_id: 'test org' }
const agent = 'agent/test'
const workId = 'work/test'
const session = 'session/test'
const draftId = 'draft/test'
const prefix = '/service/v1/agents/agent%2Ftest'
const time = '2026-01-01T00:00:00Z'
// Synthetic fixtures based on the Engine contract. No recorded staging data.
const oldArtifact = { artifact_id: 'art_example', status: 'ready' } satisfies ArtifactRecord
const artifact = { ...oldArtifact, work_id: workId, work_version: 1 }
const version = {
  work_id: workId, version: 1, title: 'Example', base_version: null, op: 'create',
  actor_uid: ownership.owner_uid, created_at: time, artifact,
}
const summary = {
  work_id: workId, agent_id: agent, title: 'Example', kind: 'markdown', head_version: 1,
  version_count: 1, public: true, latest_url: 'https://artifacts.example.test/works/test/',
  created_at: time, updated_at: time,
}
const notice = {
  type: 'draft.updated', kind: 'snapshot', draft_id: draftId, path: '/workspace/sample.md',
  seq: 9000, revision: 'draft-revision', extra: true,
}
const snapshot = { ...notice, content: '# Example' }
const skipped = { ...notice, kind: 'skipped', seq: 9001, reason: 'capacity' }

function mockClient(handler: (url: URL, init: RequestInit) => Response) {
  const requests: { url: URL; init: RequestInit }[] = []
  const client = createZooworkClient({
    baseUrl, apiKey: 'synthetic',
    fetch: async (input, init = {}) => {
      const url = new URL(input)
      requests.push({ url, init })
      if (url.pathname === prefix) return Response.json({ ownership })
      return handler(url, init)
    },
  })
  return { client, requests }
}

test('Works routes keep selectors, page metadata, missing URLs and action bodies', async () => {
  const page = { works: [summary], page: 2, has_more: true, extra: 1 }
  const detail = { ...summary, head: version }
  const { latest_url: _, ...privateSummary } = summary
  const privateDetail = { ...privateSummary, public: false, head: version }
  const versions = { versions: [version], page: 3, has_more: false }
  const restored = { ...version, version: 2, op: 'restore', base_version: 1 }
  const responses = [
    Response.json(page), Response.json(detail), Response.json(versions), Response.json(restored),
    Response.json(privateDetail), new Response(null, { status: 204 }),
  ]
  const { client, requests } = mockClient(() => responses.shift()!)
  expect(await client.listWorks(agent, { page: 2, limit: 10 })).toEqual(page)
  expect(await client.getWork(agent, workId)).toEqual(detail)
  expect(await client.listWorkVersions(agent, workId, { page: 3, limit: 5 })).toEqual(versions)
  expect(await client.restoreWork(agent, workId, { version: 1, request_id: 'restore-request' })).toEqual(restored)
  expect(await client.setWorkPublic(agent, workId, false)).toEqual(privateDetail)
  expect(await client.deleteWork(agent, workId)).toBeUndefined()

  expect(requests.map(({ url, init }) => [init.method ?? 'GET', url.pathname])).toEqual([
    ['GET', prefix],
    ['GET', prefix + '/works'],
    ['GET', prefix + '/works/work%2Ftest'],
    ['GET', prefix + '/works/work%2Ftest/versions'],
    ['POST', prefix + '/works/work%2Ftest:restore'],
    ['POST', prefix + '/works/work%2Ftest:set-public'],
    ['DELETE', prefix + '/works/work%2Ftest'],
  ])
  expect(requests.slice(1).map(({ url }) => Object.fromEntries(url.searchParams))).toEqual([
    { ...ownership, page: '2', limit: '10' }, ownership,
    { ...ownership, page: '3', limit: '5' }, ownership, ownership, ownership,
  ])
  expect(requests.every(({ init }) => new Headers(init.headers).get('authorization') === 'Bearer synthetic')).toBe(true)
  expect(requests.slice(4, 6).map(({ init }) => JSON.parse(String(init.body)))).toEqual([
    { version: 1, request_id: 'restore-request' }, { public: false },
  ])
  expect(new Headers(requests[4].init.headers).get('content-type')).toBe('application/json')
})

test('draft reads preserve snapshot/skip shapes and the original API error', async () => {
  const replies = [
    Response.json(snapshot),
    Response.json({ ...skipped, snapshot }),
    Response.json({ error: { type: 'draft_expired', message: 'Expired' } }, { status: 410 }),
  ]
  const { client, requests } = mockClient(() => replies.shift()!)
  expect(await client.getLatestDraft(agent, session)).toEqual(snapshot)
  expect(await client.getDraft(agent, session, draftId)).toEqual({ ...skipped, snapshot })
  const expired = client.getDraft(agent, session, draftId)
  await expect(expired).rejects.toBeInstanceOf(ZooworkError)
  await expect(expired).rejects.toMatchObject({ status: 410, type: 'draft_expired' })
  expect(requests.slice(1).map(({ url }) => url.pathname)).toEqual([
    prefix + '/sessions/session%2Ftest/drafts/latest',
    prefix + '/sessions/session%2Ftest/drafts/draft%2Ftest',
    prefix + '/sessions/session%2Ftest/drafts/draft%2Ftest',
  ])
  expect(requests.slice(1).map(({ url }) => Object.fromEntries(url.searchParams))).toEqual([
    ownership, ownership, ownership,
  ])
})

test('draft opt-in preserves durable and unknown events without moving the resume position', async () => {
  expect(SESSION_EVENT_TYPES).not.toContain('draft.updated')
  const sse = 'id: pse1:4\ndata: {"seq":4,"event_type":"run.started"}\n\n'
    + `data: ${JSON.stringify(notice)}\n\n`
    + `data: ${JSON.stringify(skipped)}\n\n`
    + 'id: pse1:5\ndata: {"seq":5,"event_type":"future.kind","payload":{"retained":true}}\n\n'
  const { client, requests } = mockClient(() => new Response(sse))
  const collect = async (stream: AsyncIterable<SessionEvent>) => {
    const events: SessionEvent[] = []
    for await (const event of stream) events.push(event)
    return events
  }
  const normal = await collect(client.streamEvents(agent, session, { cursor: 'pse1:3' }))
  expect(requests).toHaveLength(1)
  expect(Object.fromEntries(requests[0].url.searchParams)).toEqual({ cursor: 'pse1:3' })
  expect(normal.map(event => event.eventType)).toEqual(['run.started', 'future.kind'])
  const events = await collect(client.streamEvents(agent, session, {
    cursor: 'pse1:3', deltas: ['draft.updated'],
  }))
  expect(Object.fromEntries(requests[2].url.searchParams)).toEqual({
    ...ownership, cursor: 'pse1:3', deltas: 'draft.updated',
  })
  expect(events).toEqual([
    normal[0],
    { seq: -1, eventType: 'draft.updated', payload: notice },
    { seq: -1, eventType: 'draft.updated', payload: skipped },
    normal[1],
  ])
  expect(draftUpdate(events[1])).toEqual(notice)
  expect(draftUpdate(events[2])).toEqual(skipped)
  expect(draftUpdate(events[3])).toBeUndefined()
  expect(events[3]).toMatchObject({ cursor: 'pse1:5', payload: { retained: true } })
})

test('drafts-only subscriptions send ownership and receive only live draft frames', async () => {
  const sse = ': ping\n\n'
    + 'id: pse1:4\ndata: {"seq":4,"event_type":"run.started"}\n\n'
    + `data: ${JSON.stringify(notice)}\n\n`
    + `data: ${JSON.stringify(skipped)}\n\n`
  const { client, requests } = mockClient(() => new Response(sse))
  const events: SessionEvent[] = []
  for await (const event of client.streamEvents(agent, session, {
    draftsOnly: true, cursor: 'pse1:3',
  })) events.push(event)
  expect(requests.map(({ url }) => url.pathname)).toEqual([
    prefix, prefix + '/sessions/session%2Ftest/events/stream',
  ])
  expect(Object.fromEntries(requests[1].url.searchParams)).toEqual({ ...ownership, stream: 'drafts' })
  expect(events).toEqual([
    { seq: -1, eventType: 'draft.updated', payload: notice },
    { seq: -1, eventType: 'draft.updated', payload: skipped },
  ])
})

test('drafts-only subscriptions preserve the server error when previews are unavailable', async () => {
  const { client, requests } = mockClient(() => Response.json({
    error: { type: 'not_found', message: 'draft preview is unavailable' },
  }, { status: 404 }))
  const next = client.streamEvents(agent, session, { draftsOnly: true, deltas: ['draft.updated'] }).next()
  await expect(next).rejects.toMatchObject({ status: 404, type: 'not_found' })
  expect(Object.fromEntries(requests[1].url.searchParams)).toEqual({ ...ownership, stream: 'drafts' })
})

test.each([{ deltas: ['draft.updated'] as const }, { draftsOnly: true }])(
  'aborting the first draft subscription with %o cancels a blocked Agent lookup',
  async (options) => {
    const abort = new AbortController()
    const paths: string[] = []
    let observed: AbortSignal | null | undefined
    let onStarted!: () => void
    let releaseLookup!: () => void
    const started = new Promise<void>(resolve => { onStarted = resolve })
    const client = createZooworkClient({
      baseUrl, apiKey: 'synthetic',
      fetch: async (url, init) => {
        paths.push(new URL(url).pathname)
        if (paths.length > 1) return new Response('')
        observed = init?.signal
        return new Promise<Response>((resolve, reject) => {
          releaseLookup = () => resolve(Response.json({ ownership }))
          observed?.addEventListener('abort', () => reject(abort.signal.reason), { once: true })
          onStarted()
        })
      },
    })
    const next = client.streamEvents(agent, session, {
      ...options, signal: abort.signal,
    }).next()

    try {
      await started
      abort.abort()
      expect(observed).toBe(abort.signal)
      await expect(next).resolves.toEqual({ done: true, value: undefined })
      expect(paths).toEqual([prefix])
    } finally {
      releaseLookup()
    }
  },
)

test('artifact reads and receipt types accept both pre-Works and versioned fields', async () => {
  const replies = [Response.json(oldArtifact), Response.json(artifact)]
  const { client } = mockClient(() => replies.shift()!)
  expect(await client.getArtifact(agent, oldArtifact.artifact_id)).toEqual(oldArtifact)
  const current = await client.getArtifact(agent, artifact.artifact_id)
  expect(current).toEqual(artifact)
  expectTypeOf(current.work_version).toEqualTypeOf<number | undefined>()

  const original = {
    artifactId: 'art_example', fileName: 'sample.md', contentType: 'text/markdown',
    size: 9, sha256: 'example', status: 'published', url: 'https://artifacts.example.test/test',
  } satisfies ArtifactPublishReceipt
  const additional = {
    ...original, url: null, work_id: workId, version: 1, latest_url: null,
  } satisfies ArtifactPublishReceipt
  const metadata = {
    workRef: { work_id: workId, version: 1, title: 'Example', artifact_id: original.artifactId },
  } satisfies ArtifactPublishDetails
  expect(additional.version).toBe(metadata.workRef.version)
  const { url: _, status: _status, ...file } = original
  const isolated: ArtifactPublishDetails = { sessionArtifact: { ...file, visibility: 'session' } }
  expectTypeOf(isolated.sessionArtifact).toEqualTypeOf<SessionArtifactRef | undefined>()
  expect(isolated).toEqual({ sessionArtifact: { ...file, visibility: 'session' } })
})
