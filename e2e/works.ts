// Run against a local Works-enabled Engine or local Managed Agents gateway.
import { randomUUID } from 'node:crypto'
import { parseArgs } from 'node:util'
import {
  createZooworkClient, draftUpdate, isRunFinished, runOutcome, toolCall, ZooworkError,
  type DraftSnapshotNotice, type ToolCall, type WorkRef,
} from '@zoowork-ai/sdk'
import { check, hash, safeFailure } from './guard.ts'

async function main() {
  const { values } = parseArgs({
    options: { 'base-url': { type: 'string' }, agent: { type: 'string' }, help: { type: 'boolean' } },
  })
  if (values.help) {
    console.log('node e2e/works.ts --base-url http://127.0.0.1:PORT/v1 --agent AGENT_ID\nSet ZOOWORK_API_KEY. Use a disposable local Agent with Works enabled.')
    return
  }
  const { 'base-url': endpoint, agent: agentId } = values
  check(endpoint && agentId && process.env.ZOOWORK_API_KEY, 'base_url_agent_and_key_required')
  const base = new URL(endpoint)
  check(
    base.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)
      && /^\/(?:service\/)?v1\/?$/.test(base.pathname)
      && !base.username && !base.password && !base.search && !base.hash,
    'local_api_url_required',
  )
  let streamReady!: () => void
  const ready = new Promise<void>(resolve => { streamReady = resolve })
  const client = createZooworkClient({
    baseUrl: base.href,
    fetch: async (input, init) => {
      const response = await fetch(input, {
        ...init, redirect: 'error', signal: init?.signal ?? AbortSignal.timeout(30_000),
      })
      if (new URL(input).searchParams.get('stream') === 'drafts'
        && response.ok && response.headers.get('content-type')?.startsWith('text/event-stream')) {
        streamReady()
      }
      return response
    },
  })

  const tag = `sdk-works-${randomUUID()}`
  const path = `/workspace/${tag}.md`
  const marker = `# ${tag}`
  const { session_id: sessionId } = await client.createSession(agentId, { isolation: 'shared' })
  const cancel = new AbortController()
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(300_000)])
  const events = client.streamEvents(agentId, sessionId, { signal })
  let cleanupWorkId: string | undefined

  async function waitForDraft(): Promise<DraftSnapshotNotice> {
    for await (const event of client.streamEvents(agentId!, sessionId, { draftsOnly: true, signal })) {
      const update = draftUpdate(event)
      if (update?.kind === 'snapshot' && update.path === path) return update
    }
    check(false, 'draft_stream_closed')
  }

  const pendingDraft = waitForDraft()

  async function publish(
    prompt: string, expectedVersion: number, checkout?: { path: string; version: number },
  ): Promise<WorkRef> {
    const { events: receipts } = await client.postEvents(agentId!, sessionId, [
      { type: 'user.message', content: prompt, idempotency_key: `${tag}-${expectedVersion}` },
    ])
    check(receipts.length === 1 && receipts[0].accepted !== false, 'message_rejected')
    const refs: WorkRef[] = []
    const checkouts: { runId?: string; call: ToolCall }[] = []
    for (;;) {
      const row = await events.next()
      check(!row.done, 'session_stream_closed')
      const event = row.value
      if (event.eventType === 'agent.assistant' && Array.isArray(event.payload.workRefs)) {
        refs.push(...event.payload.workRefs as WorkRef[])
      }
      const call = toolCall(event)
      if (call?.toolName === 'work_checkout' && call.phase !== 'start') {
        checkouts.push({ runId: event.runId, call })
      }
      if (!isRunFinished(event)) continue
      check(runOutcome(event) === 'succeeded', 'agent_turn_failed')
      if (checkout) {
        const calls = checkouts.filter(entry => entry.runId === event.runId)
        check(event.runId && calls.length, 'checkout_receipt_missing')
        for (const { call } of calls) {
          check(call.phase === 'end' && call.isError === false, 'checkout_failed')
          const receipt = JSON.parse(call.resultPreview ?? 'null') as { path?: string; version?: number } | null
          check(receipt?.path === checkout.path && receipt.version === checkout.version, 'checkout_receipt_mismatch')
        }
      }
      const ref = refs.find(ref => ref.title === tag && ref.version === expectedVersion)
      check(ref, `missing_publication_ref_v${expectedVersion}`)
      return ref
    }
  }

  try {
    await Promise.race([ready, pendingDraft])
    const v1 = await publish(
      `Use the write tool to write exactly "${marker}" to ${path}. Use artifact_publish on that path with title "${tag}". Publish exactly once.`,
      1,
    )
    const initial = await client.getWork(agentId, v1.work_id)
    check(initial.head.artifact.source_path === path && initial.head.artifact.session_id === sessionId, 'unexpected_work_source')
    cleanupWorkId = v1.work_id
    check(initial.public && initial.head_version === 1 && initial.head.artifact.artifact_id === v1.artifact_id, 'v1_not_created')
    const draft = await pendingDraft
    const byId = await client.getDraft(agentId, sessionId, draft.draft_id)
    const latest = await client.getLatestDraft(agentId, sessionId)
    check(byId.kind === 'snapshot' && latest.kind === 'snapshot'
      && byId.draft_id === latest.draft_id && byId.seq === latest.seq
      && byId.seq >= draft.seq && byId.content.includes(marker) && latest.content === byId.content,
    'draft_snapshot_mismatch')
    console.log('publish_v1_and_read_draft')

    const revised = `${marker} revised`
    const checkedOut = `${marker} checked out`
    const checkout = { path: `/workspace/.works/${v1.work_id}/v1/${tag}.md`, version: 1 }
    const v2 = await publish(
      `Use the write tool to replace ${path} with exactly "${revised}" with no trailing newline. Publish that same path once with artifact_publish and title "${tag}". Omit work_id and new.`,
      2,
    )
    check(v2.work_id === v1.work_id, 'same_path_did_not_append')
    const v3 = await publish(
      `Call work_checkout with work_id "${v1.work_id}" and version 1. Use the write tool to replace the returned file with exactly "${checkedOut}" with no trailing newline. Publish that returned path once with artifact_publish and title "${tag}".`,
      3, checkout,
    )
    check(v3.work_id === v1.work_id, 'checkout_did_not_append')
    const page = await client.listWorkVersions(agentId, v1.work_id, { page: 1, limit: 2 })
    const [third, second] = page.versions
    check(page.has_more && third?.version === 3 && third.base_version === 1
      && second?.version === 2 && second.base_version === 1, 'version_history_mismatch')
    const firstArtifact = initial.head.artifact
    check(second.artifact.artifact_id === v2.artifact_id && second.artifact.source_path === path
      && firstArtifact.sha256 && second.artifact.sha256 === hash(revised)
      && second.artifact.sha256 !== firstArtifact.sha256, 'v2_artifact_content_mismatch')
    check(third.artifact.artifact_id === v3.artifact_id && third.artifact.source_path === checkout.path
      && third.artifact.sha256 === hash(checkedOut)
      && third.artifact.sha256 !== firstArtifact.sha256
      && third.artifact.sha256 !== second.artifact.sha256, 'v3_artifact_content_mismatch')
    const works = await client.listWorks(agentId, { page: 1 })
    check(works.works.some(work => work.work_id === v1.work_id && work.head_version === 3), 'work_missing_from_list')
    console.log('publish_v2_and_checkout_v3')

    const restored = await client.restoreWork(agentId, v1.work_id, { version: 1, request_id: tag })
    check(restored.version === 4 && restored.base_version === 1 && restored.op === 'restore'
      && restored.artifact.artifact_id === v1.artifact_id, 'restore_did_not_reuse_v1')
    const before = await client.getWork(agentId, v1.work_id)
    const hidden = await client.setWorkPublic(agentId, v1.work_id, false)
    check(!hidden.public && hidden.head_version === 4 && !hidden.latest_url && !hidden.head.artifact.url, 'private_urls_present')
    const reopened = await client.setWorkPublic(agentId, v1.work_id, true)
    check(reopened.public && reopened.head_version === 4
      && before.latest_url && reopened.latest_url && before.latest_url !== reopened.latest_url
      && before.head.artifact.url && reopened.head.artifact.url && before.head.artifact.url !== reopened.head.artifact.url,
    'public_urls_not_rotated')
    console.log('restore_v4_and_toggle_public')

    await client.deleteWork(agentId, v1.work_id)
    cleanupWorkId = undefined
    try {
      await client.getWork(agentId, v1.work_id)
      check(false, 'work_still_readable')
    } catch (error) {
      if (!(error instanceof ZooworkError && error.status === 404)) throw error
    }
    console.log('delete_work')
  } finally {
    cancel.abort()
    await Promise.allSettled([pendingDraft, events.return(undefined)])
    try {
      if (cleanupWorkId) await client.deleteWork(agentId, cleanupWorkId)
    } finally {
      await client.deleteSession(agentId, sessionId)
    }
  }
}

main().catch(error => {
  console.error(JSON.stringify(safeFailure(error)))
  process.exitCode = 1
})
