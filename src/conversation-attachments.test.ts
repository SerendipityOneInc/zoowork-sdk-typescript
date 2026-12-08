/** SYNTHETIC offline responses; no live recording, real key, or network request. */
import { expect, expectTypeOf, test } from 'vitest'
import { createZooworkClient, ZooworkError } from './index.js'

const BASE = 'https://sdk-contract.test/service/v1'
const ROUTE = `${BASE}/agents/agent-1/conversations/session-1/attachments/event-1%3A0`
const STORAGE = 'https://storage.test/signed/report.pdf?signature=synthetic'
const FILE: Uint8Array<ArrayBuffer> = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff])

type Reply = { status?: number; json?: unknown; bytes?: Uint8Array<ArrayBuffer> }
function harness(replies: Record<string, Reply>) {
  const calls: { url: string; authorization: string | null }[] = []
  const client = createZooworkClient({
    apiKey: 'synthetic-unit-key',
    baseUrl: BASE,
    fetch: async (url, init = {}) => {
      calls.push({ url, authorization: new Headers(init.headers).get('Authorization') })
      const reply = replies[url]
      if (!reply) return new Response('unexpected', { status: 599 })
      if (reply.bytes) {
        return new Response(reply.bytes, { status: reply.status ?? 200, headers: { 'Content-Type': 'application/octet-stream' } })
      }
      return new Response(JSON.stringify(reply.json), { status: reply.status ?? 200, headers: { 'Content-Type': 'application/json' } })
    },
  })
  return { client, calls }
}

const streamRequired = {
  status: 409,
  json: { error: { type: 'attachment_stream_required', message: 'Attachments of a Session in isolation mode are not handed out as URLs' } },
}

test('readConversationAttachment downloads through the URL without sending the API key to storage', async () => {
  const { client, calls } = harness({ [`${ROUTE}/download`]: { json: { url: STORAGE } }, [STORAGE]: { bytes: FILE } })
  expect(await client.readConversationAttachment('agent-1', 'session-1', 'event-1:0')).toEqual(FILE)
  expect(calls).toEqual([
    { url: `${ROUTE}/download`, authorization: 'Bearer synthetic-unit-key' },
    { url: STORAGE, authorization: null },
  ])
})

test('readConversationAttachment reads an isolated Session attachment through the content route', async () => {
  const { client, calls } = harness({ [`${ROUTE}/download`]: streamRequired, [`${ROUTE}/content`]: { bytes: FILE } })
  expect(await client.readConversationAttachment('agent-1', 'session-1', 'event-1:0')).toEqual(FILE)
  expect(calls).toEqual([
    { url: `${ROUTE}/download`, authorization: 'Bearer synthetic-unit-key' },
    { url: `${ROUTE}/content`, authorization: 'Bearer synthetic-unit-key' },
  ])
})

test('streamConversationAttachment returns the body as a stream in both modes', async () => {
  const modes: Record<string, Reply>[] = [
    { [`${ROUTE}/download`]: { json: { url: STORAGE } }, [STORAGE]: { bytes: FILE } },
    { [`${ROUTE}/download`]: streamRequired, [`${ROUTE}/content`]: { bytes: FILE } },
  ]
  for (const replies of modes) {
    const { client } = harness(replies)
    const stream = await client.streamConversationAttachment('agent-1', 'session-1', 'event-1:0')
    expect(stream).toBeInstanceOf(ReadableStream)
    expect(new Uint8Array(await new Response(stream).arrayBuffer())).toEqual(FILE)
  }
})

test('other download errors are not retried through the content route', async () => {
  for (const reply of [
    { status: 404, json: { error: { type: 'attachment_not_found', message: 'Attachment not found' } } },
    { status: 409, json: { error: { type: 'artifact_not_ready', message: 'Attachment is not ready' } } },
  ]) {
    const { client, calls } = harness({ [`${ROUTE}/download`]: reply })
    const error = await client.readConversationAttachment('agent-1', 'session-1', 'event-1:0').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ZooworkError)
    expect(error).toMatchObject({ status: reply.status, type: reply.json.error.type, message: reply.json.error.message })
    expect(calls).toHaveLength(1)
  }
})

test('a failed storage download or content read surfaces as ZooworkError', async () => {
  const storage = harness({ [`${ROUTE}/download`]: { json: { url: STORAGE } }, [STORAGE]: { status: 403, json: { message: 'expired' } } })
  const error = await storage.client.readConversationAttachment('agent-1', 'session-1', 'event-1:0').catch((e: unknown) => e)
  expect(error).toBeInstanceOf(ZooworkError)
  expect(error).toMatchObject({ status: 403 })
  const content = harness({
    [`${ROUTE}/download`]: streamRequired,
    [`${ROUTE}/content`]: { status: 404, json: { error: { type: 'attachment_missing', message: 'Attachment is unavailable' } } },
  })
  await expect(content.client.readConversationAttachment('agent-1', 'session-1', 'event-1:0')).rejects.toMatchObject({
    status: 404,
    type: 'attachment_missing',
  })
})

test('getConversationAttachmentUrl returns the response and keeps the isolation error', async () => {
  const ok = harness({ [`${ROUTE}/download`]: { json: { url: STORAGE, future_field: true } } })
  expect(await ok.client.getConversationAttachmentUrl('agent-1', 'session-1', 'event-1:0')).toEqual({ url: STORAGE, future_field: true })
  const isolated = harness({ [`${ROUTE}/download`]: streamRequired })
  await expect(isolated.client.getConversationAttachmentUrl('agent-1', 'session-1', 'event-1:0')).rejects.toMatchObject({
    status: 409,
    type: 'attachment_stream_required',
  })
  expect(isolated.calls).toHaveLength(1)
  const missing = harness({ [`${ROUTE}/download`]: { json: {} } })
  await expect(missing.client.getConversationAttachmentUrl('agent-1', 'session-1', 'event-1:0')).rejects.toMatchObject({
    type: 'attachment_url_missing',
  })
})


test('encodes each identifier on the download and content routes', async () => {
  const route = `${BASE}/agents/agent%20%2B/conversations/session%20%2B/attachments/event%20%2B%3A0`
  const { client, calls } = harness({
    [`${route}/download`]: streamRequired,
    [`${route}/content`]: { bytes: FILE },
  })
  expect(await client.readConversationAttachment('agent +', 'session +', 'event +:0')).toEqual(FILE)
  expect(calls.map(call => call.url)).toEqual([`${route}/download`, `${route}/content`])
})

test('run output preserves nullable library IDs and optional conversation attachment IDs', async () => {
  const file = { name: 'report.pdf', content_type: 'application/pdf', size: FILE.length }
  const artifacts = [
    { ...file, artifact_id: null, conversation_attachment_id: 'event-1:0', future_field: true },
    { ...file, artifact_id: 'art_legacy' },
  ]
  const output = {
    run: { run_id: 'run-1' },
    items: [{ seq: 1, kind: 'attachment', source: 'tool', artifacts }],
    has_more: false,
    next_cursor: null,
    output_complete: true,
  }
  const { client } = harness({
    [`${BASE}/agents/agent-1/sessions/session-1/runs/run-1/output`]: { json: output },
  })
  const result = await client.getRunOutput('agent-1', 'session-1', 'run-1')
  const attachment = result.items[0].artifacts[0]
  expectTypeOf(attachment.conversation_attachment_id).toEqualTypeOf<string | undefined>()
  expectTypeOf(attachment.artifact_id).toEqualTypeOf<string | null>()
  expect(result).toEqual(output)
})
