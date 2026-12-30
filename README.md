# @zoowork-ai/sdk

TypeScript SDK for the [ZooWork Managed Agents](https://zoowork.ai/docs/) API. Developer Preview.

Zero runtime dependencies — it uses the platform `fetch`, which you can override for edge runtimes and tests. ESM only. Requires Node.js 22 or later; use the latest security release of your Node.js line.

Coding assistants: the installed package includes `dist/AGENTS.md`, which explains how to check
the docs against the installed version.

```bash
npm install @zoowork-ai/sdk
```

## Quickstart

Create a Project API key in [ZooWork Platform](https://platform.zoowork.ai). The secret is shown once. Save it as `ZOOWORK_API_KEY` on your server. Agent and Session access is scoped to the key's Project. Initialize Organization billing and bind owner credentials; sign in and rebind when the API requests it.

```ts
import { createZooworkClient } from '@zoowork-ai/sdk'

const zc = createZooworkClient({ apiKey: process.env.ZOOWORK_API_KEY })

// Or set ZOOWORK_API_KEY and pass nothing at all:
// const zc = createZooworkClient()
```

The base URL has a working default, so you do not configure an endpoint. Override it with
`ZOOWORK_BASE_URL`, or with `baseUrl` on the call, to point at a different deployment.

```ts
// 1. Create an agent. Ownership is derived from your key, so `resource` is all you
//    send. Select a model returned by this deployment instead of relying on a
//    remembered id or on a server default that can rotate.
const models = await zc.listModels()
const primary = models.find(
  (model) => model.selectable !== false && model.model === 'litellm/gpt-5.6-terra',
)?.model
if (!primary) throw new Error('Choose a selectable model returned by listModels()')

const agent = await zc.createAgent({
  resource: { name: 'research-agent', model: { primary } },
})

// 2. Start it. Without this, createSession() returns 409 agent_not_running.
await zc.startAgent(agent.agent_id)
await zc.waitUntilRunning(agent.agent_id)

// 3. Open a session with the first message already in it.
const session = await zc.createSession(agent.agent_id, {
  initial_events: [{ type: 'user.message', content: 'What can you do?' }],
})
```

`listModels()` can include a model whose retirement has started. Check `selectable !== false`
before using a catalog row in a new Agent or config. A non-selectable choice returns
`409 model_not_selectable`; `expired_fallback_to` names the reviewed replacement when present.

To set a default thinking level, read the levels a model supports from `listModels()` and
choose one of them in `model.thinking` (`'off' | 'low' | 'medium' | 'high' | 'max'`). Omit it to
use the platform default; send `thinking: null` in an `updateAgent` call to clear it. A schedule's
`agentTurn` payload accepts the same `thinking` values; on `updateSchedule`, omitting it keeps the
stored value and `null` clears it.

```ts
// `models` and `primary` come from the listModels() example above.
const info = models.find((m) => m.model === primary)
const wanted: ThinkingLevel = 'high'

// Set the level only when the model supports it; otherwise leave `thinking` out and the
// Agent follows the platform default.
const model: AgentResource['model'] = { primary }
if (info?.thinking?.levels.includes(wanted)) model.thinking = wanted

const tuned = await zc.createAgent({ resource: { name: 'deep-research-agent', model } })

// Clear it later. `model.thinking` merges, so `primary` is not needed. `satisfies AgentUpdate`
// makes the compiler reject an unknown level (updateAgent itself accepts any object).
await zc.updateAgent(tuned.agent_id, { model: { thinking: null } } satisfies AgentUpdate)
```

Agent resources also accept `userTimezone`, a named IANA timezone used for prompt and message
time context, and `include_global_skills: false` to disable automatic global Skills while keeping
explicitly listed Skills. `skills: []` also opts out. Schedule timezones are configured
separately. `memory: { dreaming: { enabled: false } }` stops the runtime from consolidating the
Agent's Memory between turns; it is on by default, and the Agent read reports it as `memory`.

## Configuration

| Option | Environment variable | Default |
|---|---|---|
| `apiKey` | `ZOOWORK_API_KEY` | none - construction throws without one |
| `baseUrl` | `ZOOWORK_BASE_URL` | the public gateway (`DEFAULT_BASE_URL`) |
| `fetch` | - | `globalThis.fetch` |

An explicit option always beats the environment variable.

> **Wait on `status.desired_state`, never on `status.actual_state`.**
> `actual_state` is derived from the desired state and the active config: an enabled agent
> with a rendered config reports `active`, including an API-only agent with no channels.
> Channel health is not part of it, and the `status.channels` counts are legacy placeholders
> (always `0`). `actual_state` is not readiness, and `running` is not one of its values.
> Use `await zc.waitUntilRunning(agentId)`; it correctly polls `desired_state`.
> `status.agent_desired_state` and `status.computer_desired_state`, when present, show the
> agent's own switch and its Computer's state, which `desired_state` combines.

## Platform Agent Build

[Run the TypeScript Build chat example](examples/build-chat.ts) with a Project Key.
Deploy the Engine changes before the Platform API changes. Set `ZOOWORK_API_KEY` in the server
environment. Keep the Project Key on the backend so the browser only calls your backend.
Build messages support text only.

From this checkout, install dependencies and start the demo.

```bash
corepack pnpm@10 install --frozen-lockfile
corepack pnpm@10 exec tsx examples/build-chat.ts
```

Open `http://127.0.0.1:18082`. Create a Build Agent and ask it to configure itself. After each turn
the page reads `getBuildRun` with the event's run ID. It shows saved, applied, superseded, and
conflict states independently of the model's reply. Refresh results to recheck an earlier turn.
Open a normal task with the same Agent to use its applied revision. The browser resumes disconnected
streams via the backend using the last SSE cursor.

Use `createBuildAgent` and `retryBuildApply` with an explicit `idempotencyKey`. You can read the
current state with `getBuild`, reopen the Build chat with `openBuildSession`, and inspect saved
changes with `listRevisions` and `getRevisionDiff`.
Quick commands in `getBuild` have `name` and `prompt`. Each revision in `listRevisions` has
`revision_id`, a nullable `parent_revision_id`, `commit_message`, `created_at`, and
`validation_passed`. The example creates real Agents and runs on a live deployment. Delete the
demo Agent when finished.

## Listing agents and pagination

`listAgents()` returns an awaitable, async-iterable request. Use `for await` to traverse all
matching agents; the SDK requests each next page only as you consume the results:

```ts
for await (const agent of zc.listAgents({ labels: { project: 'research' } })) {
  console.log(agent.agent_id)
  // break when you have enough; later pages will not be fetched.
}
```

For a single page, `await` the request and read `.data`. The page preserves `page`,
`page_size`, and `total`, and exposes `next_page` (`null` when there are no more results):

```ts
const page = await zc.listAgents()
console.log(page.data, page.total, page.next_page)

if (page.hasNextPage()) {
  const next = await page.getNextPage() // retains the original label filters
  console.log(next.data)
}
```

You can also use `for await (const agent of page)` to iterate from an already-fetched page,
or `for await (const batch of page.iterPages())` to process one page at a time.
`getNextPage()` rejects if there is no next page; errors fetching later pages reject iteration.

The API uses **numeric pages starting at 1**, with a fixed page size of 100. The SDK derives
`next_page` from the returned `page`, `page_size`, and `total`; it is a number, not an opaque
cursor. To resume explicitly, use `zc.listAgents({ page: nextPage, labels: originalLabels })`.
There is no configurable `limit`. Pagination is not a snapshot: concurrent additions or
deletions can shift results between pages.

**Migration from the array return:** replace `const agents = await zc.listAgents(opts)` with
`const { data: agents } = await zc.listAgents(opts)` to keep reading one page, or switch to
`for await` to read every match. Missing or invalid pagination metadata now raises an error
instead of silently returning an empty or apparently complete array.

## Streaming a turn

`run.finished` ends a turn; assistant text arrives on `agent.assistant`.

```ts
import { assistantText, customToolUse, isRunFinished, runOutcome, toolCall } from '@zoowork-ai/sdk'

for await (const ev of zc.streamEvents(agent.agent_id, session.session_id)) {
  process.stdout.write(assistantText(ev)) // '' for every non-assistant event

  const call = toolCall(ev) // present only on agent.tool; pair start/end by toolCallId
  if (call?.phase === 'start') console.log(`\n[tool] ${call.toolName}`)

  if (isRunFinished(ev)) {
    console.log(`\n-> ${runOutcome(ev)}`) // succeeded | failed | aborted
    break
  }
}
```

Three things worth knowing before you write that loop:

- **The stream is session-scoped and does not close when a turn ends.** The server closes it after an idle period. Break on `isRunFinished(ev)` yourself, or you block until that timeout.
- **Save the opaque cursor.** After consuming an event, retain `ev.cursor` and resume with `{ cursor }`. Do not derive it from `seq` or mix it with `after`: `after` selects the deprecated event lane, which numbers events differently and omits user-input events, so `after: ev.seq` silently skips events. Calls that pass `after` resolve to a `@deprecated` overload, which editors strike through. Listed events carry no cursor: continue a listing from the page's `nextCursor`, which `listAllEvents({ cursor })` also accepts. The SDK sends the cursor in the query; do not rely on a raw `Last-Event-ID` header passing through the public gateway.
- **The default unified REST and SSE wire formats use snake_case.** Older event formats differ; the SDK normalizes both into `SessionEvent`, where you read `eventType`. Keep the cursor unchanged.

For API sessions, `user.message` can carry `actor: { ref: 'customer-42' }`, including in
`initial_events`. This source-reviewed field selects per-user memory attribution. Your server
must authenticate the user and authorize the session; `actor.ref` does neither. It does not
isolate the shared agent's sandbox files or erase a session's previous context. Omit `actor`
to use the owner; IM sessions reject it. See the field's SDK comment for input constraints.

## Agent Skills

New Agents receive global Skills by default. Use `listAgentSkills(agentId)` to inspect attached Skills. At create time, each `resource.skills` entry needs a `skill_id` and stays on the version resolved at creation, including `'latest'`; to keep a Skill on the newest version, assign it after creation with no `versionPin`. `include_global_skills: false` or an empty list opts out of automatic global Skills. An entry with `name` makes the list the Agent's exact Skill set, drops global Skills, and makes later assignment calls return `409 source_owned_skills`. A named Project key uploads Skills to its Project scope; a Default Project key uploads at organization scope. Keep source changes in your application; use persona documents for standing instructions and Session messages for text task data.

## Schedules and exec

```ts
await zc.createSchedule(agent.agent_id, {
  schedule_id: 'daily-report',
  schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'Asia/Singapore' },
  payload: { kind: 'agentTurn', message: 'Generate the daily report.' },
})

await zc.triggerSchedule(agent.agent_id, 'daily-report') // run it once, now

const { exit_code, stdout } = await zc.exec(agent.agent_id, ['bash', '-lc', 'pwd'])
```

## Send a file to an Agent

```ts
import { readFile } from 'node:fs/promises'

const file = await zc.uploadFile(agent.agent_id, 'input/report.pdf', await readFile('report.pdf'))
// file.path === '/workspace/input/report.pdf'; tell the Agent to read that path.
```

`uploadFile` copies bytes or a string into the Agent's sandbox and verifies the SHA-256 there
before the file appears at its path. A relative path resolves against `/workspace`. It needs an
agent-scope sandbox.

Inside `/workspace`, files can be up to 256 MiB, and paths containing `..` and targets that are
symlinks or directories are rejected. The bytes go to file storage through a signed URL, without
your API key, so your network must allow HTTPS to the storage host as well as to the API. The SDK
then tries to delete that temporary copy. A failed delete does not change the upload's outcome, and
the copy may stay in your project. If the connection is lost during the last step, the file may
already be in place: check it before uploading again.

An absolute path outside `/workspace`, such as `/tmp/report.pdf`, is sent through `exec` about
72 KB per call instead, so it suits files up to a few megabytes.

- **Schedules outlive their agent.** `stopAgent` and `deleteAgent` leave the definitions in
  place. While the agent is stopped or deleted, each fire is skipped without starting a turn,
  with reason `runtime_stopped` (the `reason` of a `schedule.skipped` webhook event). List and
  delete schedules you no longer need yourself. Also available: `getSchedule`, `updateSchedule`,
  `triggerSchedule`, `listScheduleRuns`.
- **`updateSchedule` must omit `sessionTarget`.** It is immutable, and echoing it back from a
  `getSchedule` result — the obvious thing to do — is a 400. The types refuse it for you.
- **An interval uses `{ kind: 'every', everyMs: 60_000 }`.** Optional `anchorMs` aligns it.
  The earlier `every` type was incorrect; migrate explicitly, without guessing string units.
  This correction and optional `ScheduleRun.session_id` are source-reviewed. Use that session
  link only when present; it is not a run-success indicator.
- **`exec` resolves on a failed command.** A non-zero exit is still HTTP 200: check `exit_code`,
  don't wait for a rejection. It runs in `/workspace` and needs an agent-scope sandbox.
- **A cron job can carry an outcome gate.** `payload.outcome` says what "done" looks like — a
  sandbox `command` whose exit 0 means satisfied, or an LLM `rubric` graded in a fresh context.
  The run evaluates and revises itself up to `maxIterations` (1–5), and under the default
  `publish: 'after_satisfied'` a result that failed evaluation is not announced. An agent-level
  default lives at `resource.outcome`; a job's own `outcome` overrides it, and an explicit
  `null` opts the job out. Cron fires only — interactive sessions never evaluate.

## Sessions, approvals, environments

`createSession` takes `isolation: 'shared' | 'session'` (default `shared`). `session` separates
that Session's workspace, Memory, Artifacts and file references from other Sessions; it does not
isolate the Agent owner's platform, GitHub, browser or model-billing credentials from
model-driven sandbox code. See the [owner credential boundary](#vault-beta).

`listSessions` keeps the legacy numeric-page contract. Use `listSessionPage` for the filtered
cursor lane: it starts with `sls1:0`, accepts channel/surface/runtime/archive filters, and returns
`next_cursor` plus a `list_cursor` on each row. Cursors are opaque and bound to the same filters.
Pass `{ includeDeleted: true }` to include deletion tombstones for reconciliation; returned rows
then carry `deleted` and the page carries `includes_deleted: true`. This flag is part of the cursor
scope, so do not reuse a cursor created without it.
`archiveSession` and `deleteSession` round out the session surface. There is no
`patchSession`: the gateway does not proxy `PATCH` at all (405), so session `metadata` is fixed at
creation time.

`getSessionModel` and `updateSessionModel` read and change the model and thinking level of one
Session from its next turn, without changing the Agent. Verified on staging on 2026-11-26 with
`pnpm test:e2e:session-model`: read, set model and level, stale version (409), change only the
level, clear it, reset, unknown model (400), and archived Session (409). Not verified live: the
effect on a turn, and Vault, subscription and `auto`-routing Agents.

```ts
const state = await zc.getSessionModel(agentId, sessionId)
if (state.writable) {
  const target = state.available_models.find(model => model.thinking.levels.length > 0)
  const level = target?.thinking.levels[0]
  if (target && level) {
    try {
      await zc.updateSessionModel(agentId, sessionId, {
        expected_selection_version: state.selection_version,
        expected_config_version: state.config_version,
        model_id: target.id,
        thinking: level,
      })
    } catch (err) {
      if (!(err instanceof ZooworkError) || err.type !== 'task_model_changed') throw err
      // Read again and decide whether to apply the change with the new versions.
    }
  }
}
```

When writes are disabled, `available_models` is empty and `unavailable_reason` explains why.
`state.thinking` is the Session's own level. `state.default_thinking` is the inherited Agent level,
or `null` while the model is one fixed with `updateSessionModel` and when following an `auto` Agent
with no selected model. Once a model is fixed this way, the Session no longer inherits the Agent's
level. Without a level of its own it uses the model's default. A model the Agent switched to itself
during a turn also reads as `mode: 'override'` but keeps inheriting the Agent level. For example, when following the Agent, sending only its current
`model_id` fixes that model with `thinking: null`. Clearing only the level while following the
Agent is a no-op. Use `model_id: null` to follow the Agent's model and level again.

An application-executed tool is declared in `resource.custom_tools`. When
`customToolUse(ev)?.phase === 'requested'`, execute the named operation and call
`resolveCustomToolCall`; `listCustomToolCalls` recovers pending work after a restart. You may also
post a typed `user.custom_tool_result` event to the owning session. The run reports
`awaiting_approval` while paused, so use `pending_custom_tool_calls` to distinguish this wait from
a normal approval. These contracts are source-reviewed and need deployment verification.

At most 32 custom tools are accepted. `timeoutMs` defaults to 600,000 ms and is at most
86,400,000 ms. A result carries 1 to 16 text, JSON or base64 image blocks; pass `endTurn: true`
(or `end_turn: true` on `user.custom_tool_result`) to stop further LLM turns once all tool calls
in the current batch finish, timeout, or cancel (`isError: true` remains orthogonal and can be
combined without triggering an LLM retry). On Session events, `run.finished` carries
`status: 'succeeded'` and `turnEndReason: 'custom_tool'` (or `'yielded'` if `sessions_yield`
also fired in the same turn); on Webhooks, a custom-tool-ended turn emits `run.finished` with
`data.turn_end_reason: 'custom_tool'`, whereas a turn where `sessions_yield` takes precedence
emits `run.yielded` instead of `run.finished` (so webhook consumers subscribed only to
`run.finished` will not receive a yielded turn).

For tenant MCP registration, use `client.mcpServers` with a Project API key. Create a draft,
call `enable` with its revision, then poll `get` until the registration is active. Add
`{ type: 'registered', server_id: id }` to the Agent's `resource.mcp` to use it.
The registry is scoped to the key's project and is available to every Platform project.
Raw tool names use 1–44 ASCII letters, digits, underscores, or hyphens.

`mcpServers.usage({ startDate, endDate, serverId, agentId, groupBy })` reports calls, errors and
latency for the project's registered servers, grouped by `day` (default), `server`, `tool` or
`agent`. Dates are UTC and inclusive, up to 90 days; the default is the last 30. Use it for
monitoring, not for billing or reconciliation.

An MCP server declaration's `context` is opt-in and is not authentication: it passes runtime
coordinates such as the Agent and Session IDs to the server. `permission` sets the server's default
approval; `tools` overrides it per exact tool name.

```ts
const call = customToolUse(ev)
if (call?.phase === 'requested') {
  await zc.resolveCustomToolCall(agentId, call.callId, {
    content: [{ type: 'json', value: { price: 42 } }],
    resolvedBy: 'pricing-service',
  })
}
```

`listApprovals` / `resolveApproval` expose the approvals resource — `decision` is one of
`allow-once`, `allow-always`, `deny`. End-to-end approval and turn-budget behavior need
separate verification on the deployment you use.

Approval response fields are source-reviewed, not end-to-end verified: read `requested_at`,
`allowed_decisions` and optional timeout/resolution fields defensively. `signaled: true` means
the resolution was accepted; a returned `status: 'pending'` is not completed execution.

Platform uses its managed Environment. Root Environment administration returns `404 service_api.not_found` for Project keys. An exported method does not expand a key's permissions.

Channels (`listChannels`, `addChannel`, `startChannelSetup` and the other channel methods) are deprecated. With a channel, chat messages reach the Agent without passing through your backend, so your application cannot check the sender, choose the Session's isolation, attach a Vault, or run custom tools for that conversation. To let people talk to an Agent in WeChat, WeCom, Feishu, Slack or DingTalk, connect the chat platform from your backend and create Sessions there; see [Sessions from a chat platform](https://zoowork.ai/docs/en/build/sessions#chat-platforms). Existing connections keep working, and the methods remain callable.

## Artifacts and the system prompt

```ts
const { artifacts, has_more } = await zc.listArtifacts(agent.agent_id)
const { url } = await zc.downloadArtifact(agent.agent_id, artifacts[0].artifact_id)

const { declaration, effective } = await zc.getSystemPrompt(agent.agent_id)
```

The Agent adds files to its Artifact library during a turn with `deliver_files`
(`artifact_publish` on legacy deployments). The Artifact API lists and deletes library files.
`downloadArtifact` mints a fresh URL. Treat it as a revocable bearer credential. The SDK derives
and caches the required `owner_uid` and `org_id` selectors with one extra GET on first use.

`getSystemPrompt` answers the pinned template version and the rendered result;
`previewSystemPrompt` assembles the exact prompt for a given set of runtime facts without
touching any session. The pin is set at create time and never follows a later platform
activation on its own — moving it is one explicit call, `upgradeSystemPrompt`, which takes
the agent's current `config_version` as a CAS (`409 config_version_changed` on a stale one)
and answers the new pin plus the version bump it cost.

## Files the Agent delivered to a Session

The Agent delivers files with `deliver_files` (`artifact_publish` for the Artifact library on
legacy deployments). Read the run output with `getRunOutput`. Use `conversation_attachment_id` for
Session-only files and files forwarded from another Agent. If that field is absent and the file
has an `art_…` ID in `artifact_id`, use the Artifact library. A run output page can include entries
with neither ID.

```ts
const output = await zc.getRunOutput(agentId, sessionId, runId)
for (const { artifacts } of output.items) {
  for (const file of artifacts) {
    let bytes: Uint8Array
    if (file.conversation_attachment_id) {
      bytes = await zc.readConversationAttachment(agentId, sessionId, file.conversation_attachment_id)
    } else if (file.artifact_id) {
      const { url } = await zc.downloadArtifact(agentId, file.artifact_id)
      if (!url) throw new Error('Missing Artifact download URL')
      const response = await fetch(url)
      if (!response.ok) throw new Error(`Artifact download failed (${response.status})`)
      bytes = new Uint8Array(await response.arrayBuffer())
    } else {
      continue
    }
    // Process the file bytes.
  }
}
```

If you start from events, use an `attachment.created` event ID followed by `:0` only for an
event-derived attachment visible to the receiving Session. The event list can include
`deliveryIntent: "session_result"` or `"none"` entries that the conversation attachment routes
cannot read. For ordinary shared files that were not forwarded, the timeline normally carries an
`art_…` ID. Read those files through the Artifact library.

`readConversationAttachment` reads the bytes and `streamConversationAttachment` returns a
`ReadableStream`. Both try the download URL first and fetch it without the API key. If the
server responds with `409 attachment_stream_required`, they read the bytes through the API.
`getConversationAttachmentUrl` returns download metadata with a bearer URL. Anyone holding the
valid URL can read the file. The method throws a `ZooworkError` with that status and type when
the attachment requires streaming.

## Receiving webhooks

Verification needs the **raw request bytes**. `express.json()` and most framework body parsers
consume them, and a `JSON.parse` → `JSON.stringify` round trip does not reproduce them byte for
byte, so read the body before anything else touches it. The example requires your
application to supply `acceptOnce`, an atomic durable insert plus work-item enqueue, before it
returns 204. A worker processes that item separately:

```ts
import { createServer } from 'node:http'
import { knownWebhookEvent, unwrapWebhook, ZooworkWebhookError } from '@zoowork-ai/sdk'

createServer(async (req, res) => {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const rawBody = Buffer.concat(chunks)

  let event
  try {
    // Defaults to ZOOWORK_WEBHOOK_SECRET, or pass `secret: [newest, previous]` explicitly.
    event = await unwrapWebhook({ headers: req.headers, rawBody })
  } catch (error) {
    if (error instanceof ZooworkWebhookError) {
      console.warn('rejected webhook', error.code) // never carries the secret, signature or body
      res.writeHead(400).end()
      return
    }
    throw error
  }

  // Validate identity, then atomically persist the event and a durable work item.
  // Implement acceptOnce with a unique webhook-id; a duplicate is successful too.
  if (event.id !== req.headers['webhook-id']) { res.writeHead(400).end(); return }
  try { await acceptOnce(event.id, event) } catch { res.writeHead(503).end(); return }
  res.writeHead(204).end()

  // Dispatch this switch in the durable worker.
  const known = knownWebhookEvent(event)
  if (!known) return // keep unknown events accepted without side effects
  switch (known.type) {
    case 'run.finished':
      console.log(known.data.run_id, known.data.status)
      break
    case 'approval.requested':
      console.log(known.data.approval_id, known.data.tool_name)
      break
  }
}).listen(3000)
```

`verifyWebhookSignature` is the same check without the parse, for a handler that wants the bytes.
Both are `async`: the HMAC is WebCrypto (`crypto.subtle`), which is how this SDK verifies
signatures with no runtime dependency and still runs in Workers, Deno and the browser.

### Rotating the secret without a deploy

`ZOOWORK_WEBHOOK_SECRET` accepts **several secrets**, separated by whitespace or commas. During a
rotation window the sender signs under every active key, so a receiver that lists both accepts
whichever one signed a given delivery:

```sh
ZOOWORK_WEBHOOK_SECRET="whsec_<new> whsec_<previous>"   # commas work too
```

Splitting is unambiguous because a secret is `whsec_` plus standard base64 of 32 bytes — no comma,
no whitespace. The Python SDK reads the variable the same way, so one deployment's configuration
serves both. A `secret` you pass explicitly is never split: a string is one secret, and several go
in an array.

Four more things worth knowing:

- **The clock window is checked against the `webhook-timestamp` header, not the envelope's
  `created_at`.** A retry of an old event carries a fresh timestamp and verifies; `created_at`
  still says when the fact happened. The default tolerance is ±300s.
- **A body over 16 KiB is refused before it is hashed** — the sender's own envelope ceiling.
- **Unknown event types are normal.** New types ship within a schema version, and a receiver that
  fails one only makes the sender retry it and then dead-letter it. Acknowledge and ignore.
- **A repeated `webhook-id`, `webhook-timestamp` or `webhook-signature` header is rejected**, not
  resolved to one of its values: choosing would be a guess about which send arrived. The Python
  SDK rejects it too.
- **`unwrapWebhook` checks six fields and no more** — `object`, `id`, `type`, `schema_version`,
  `created_at`, `data` — so a field or event type a later API release adds is not a reason to
  drop a delivery. `schema_version` must be a number with an **integer value**: `1` and `1.0` both
  pass, since JSON has one numeric type and they are the same number, while `1.5` is rejected with
  `invalid_payload`. The Python SDK reaches the same verdict on the same envelope.

`ZooworkWebhookError.code` is the contract to match on — `invalid_secret`, `body_too_large`,
`missing_header`, `invalid_header`, `timestamp_out_of_window`, `signature_mismatch`,
`invalid_payload` — and those strings are identical in the Python SDK. The class shape is not: here
it extends `Error`, while the Python SDK makes it a subclass of its own `ZooworkError` carrying a
400. Match on `code`, and do not port `instanceof` checks between the two.

You do not have to use this SDK to verify. ZooWork emits plain
[Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks), so the official
library for any language works with the same `whsec_` secret and the same raw body — npm
[`standardwebhooks`](https://www.npmjs.com/package/standardwebhooks), PyPI
[`standardwebhooks`](https://pypi.org/project/standardwebhooks/), or another of the ports. The
fixed vectors in [`src/__vectors__/webhook-vectors.json`](src/__vectors__/webhook-vectors.json)
are copied verbatim from Engine and are byte-compatible with all of them.

## Vault (beta)

> **Beta.** Vault is available in the ZooWork production environment. An account or environment
> where it is not enabled still fails the Vault methods with 404 `service_api.not_found`, and
> `createSession` with Vault fields with 400 `vault.session_fields_unavailable`. The SDK throws a
> `VaultBetaUnavailableError` for both (check with `isVaultBetaUnavailable(err)`); `err.type` keeps
> the server code. Behaviour and fields may change before general availability.

> **Owner credential boundary.** Session isolation (`isolation: "session"`) separates a Session's
> sandbox workspace, Memory, Artifacts and file references from other Sessions. It does not isolate
> the Agent owner's platform identity, GitHub and browser logins, or model billing permissions:
> model-driven code in the sandbox can still use the owner's credentials for these. The Agent
> definition (instructions, Skills, tool configuration) stays shared. MCP credentials stored in a
> Vault are not placed in the sandbox's environment variables. Session isolation is not
> owner-credential isolation.

A Vault stores credentials for an Agent's MCP servers. A Session created with `vault_ids` uses
them; responses never return a secret. Vault needs a Platform API key. A project key manages its
project's Vaults. Use the Default Project key for org Vaults: a project key cannot read or manage
them (403 `vault.management_forbidden`).

Declare each MCP server that should use Vault credentials on the Agent with
`auth: { type: 'vault' }` (and no `credential`; the `url` must be HTTPS without embedded
credentials, query or fragment). Engine uses a Vault credential only for such a server:

```ts
await zc.updateAgent(agentId, {
  mcp: [{ name: 'tools', url: 'https://mcp.example.com/mcp', auth: { type: 'vault' } }],
})
```

A Session without a Vault binding never connects to that server.

```ts
const vault = await zc.createVault(
  { scope: 'project', project_id: 'proj_…', name: 'user-a', metadata: { user: 'a' } },
  { idempotencyKey: 'vault-user-a' },
)
await zc.createVaultCredential(vault.id, {
  name: 'github', purpose: 'mcp', provider_account_ref: 'gh-user-a',
  auth: { type: 'static_bearer', mcp_server_url: 'https://mcp.example/github', access_token: token },
}, { idempotencyKey: 'cred-user-a-github' })

const session = await zc.createSession(agentId, {
  isolation: 'session',          // required with vault_ids; use `session` for a multi-user Agent
  vault_ids: [vault.id],
  external_user_ref: 'user-a',   // a label for your records, not an authorization
  initial_events: [{ type: 'user.message', content: 'List my open issues' }],
}, 'session-user-a-1')           // Idempotency-Key, required with Vault fields
saveBinding(session.session_id, session.vault_binding!.revision) // keep it for revoke/offboarding
```

Rules:

- One logical operation, one `idempotencyKey`. Retry a timeout or 503 `vault.unavailable` with the
  same key. A key reused for another request (another Vault, another body) is 409
  `vault.idempotency_conflict`.
- Update, archive, delete and revoke take `revision` (sent as `If-Match`). A stale one is 412
  `vault.revision_conflict`: read the resource again. `validateVaultCredential` takes neither key
  nor revision.
- A retried delete answers 204 again; reads of a deleted resource answer 404 `vault.not_found`.
- Rotating an `mcp_oauth` credential's token needs `expires_at` (`null` when the provider gave no
  expiry).
- With Vault fields, `createSession` needs `isolation`. Omit the Vault fields you do not use; one
  that is present, even `null` or `[]`, makes the request a Vault request.
- Read `credential.health` through `vaultCredentialHealthState(credential)`. Only `ok` is healthy.
  Show a re-authorize prompt on `reauthorization_required` and a rotate prompt on `expired`
  (`updateVaultCredential`). A state the SDK does not know reads as `unknown`.
- A Session's Vault errors carry two spellings. Session routes answer the dotted code at the top
  level (`"code": "vault.binding_revoked"`) and keep Engine's code in `error.type`
  (`vault_binding_revoked`), which is what `err.type` holds; an older service answers only
  `error.type`. Match with `vaultSessionErrorCode(err)`: it reads the top-level `vault.*`
  code when present, accepts either spelling otherwise, and returns the dotted one
  (`vault.binding_revoked`, `vault.binding_expired`, `vault.profile_restricted`).
- `err.code` (beta) is the body's top-level `code`, read from the whole body; `bodySnippet` keeps
  only the first 600 characters, so do not parse codes back out of it. It is the server's code, not
  a Node.js system error code. `isVaultBetaUnavailable(err)` matches
  `vault.session_fields_unavailable` in either `err.code` or `err.type`.

When a user leaves, either archive or delete that user's dedicated Vault or credential (MCP calls
that need it are refused from then on; the Sessions and their other tools keep working), or revoke
that user's Sessions. ZooWork does not
model end users, so your application keeps the user → Session mapping:

```ts
const ledger = await zc.createVaultOffboarding(
  { sessions: [{ agent_id: agentId, session_id, revision }], external_user_ref: 'user-a' },
  { idempotencyKey: 'offboard-user-a' },
)
let current = ledger
const deadline = Date.now() + 10 * 60_000
while (current.status === 'in_progress' && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 30_000))
  current = await zc.getVaultOffboarding(ledger.id)
}
// Still `in_progress` at the deadline: the service keeps retrying; read the ledger again later.
// `completed`: every Session revoked. `incomplete`: check each Session's `state`;
// `not_found` is NOT a revocation.
```

`revokeSessionVaultBinding(agentId, sessionId, { idempotencyKey, revision })` revokes one Session
directly. Its 404 `service_api.not_found` can mean an unknown Agent or Session as well as Vault
not being enabled, so it is not reported as `VaultBetaUnavailableError`. See
[`examples/vault.ts`](examples/vault.ts).

## Errors

Every non-successful response throws `ZooworkError`. Match `err.type` or `err.status`, never the
message. `err.code` holds the body's top-level dotted code when it differs from `type`. Diagnostic
fields are `contentType`, `bodySnippet` (the first 600 characters of the body), `cfRay`,
`requestId` and `retryable` (`true` for 408, 429, 502, 503 and 504; a retry still needs an
idempotency key to be safe).

## Two helpers

```ts
const agent = await zc.waitUntilRunning(agentId)          // polls desired_state, not actual_state
const events = await zc.listAllEvents(agentId, sessionId) // pages past the silent 500 cap
```

Each wraps a trap that is invisible from the outside: readiness lives in `status.desired_state`,
and `listEvents` truncates at 500 events with nothing in the response to say it did.

## Documentation

Full guides and the capability matrix: **[zoowork-agents-docs](https://zoowork.ai/docs/)**.

Runnable examples in [`examples/`](examples):

- [`live-smoke.ts`](examples/live-smoke.ts) — drive one agent through one turn and verify the REST and SSE reads agree.
- [`capability-probe.ts`](examples/capability-probe.ts) — create a throwaway agent, walk the whole lifecycle, and print a verdict per capability.
- [`vault.ts`](examples/vault.ts) — **beta**: a Vault per user, a credentialed Session, then offboarding.

## Testing and publishing (maintainers)

Testing and publishing are independent commands. After cloning this repository on a new
machine, install its locked development dependencies:

```sh
pnpm install --frozen-lockfile
```

Run staging E2E explicitly when you want to verify the SDK (Node 22.20+):

```sh
pnpm test:e2e
```

The command prepares an isolated test package, prints individual offline cases and timed live
steps, and asks for a staging API key with input hidden. Submitting the key authorizes one
temporary Agent/Session, one potentially billable model turn and cleanup. JSON reports remain
in its printed private directory. The test never publishes. Normal `pnpm test` is offline
and needs no key. See [E2E and recovery instructions](e2e/README.md) for scope and options.

Publishing runs through [`.github/workflows/release.yml`](.github/workflows/release.yml). Configure
the npm package's Trusted Publisher once with organization `SerendipityOneInc`, repository
`zoowork-sdk-typescript`, workflow `release.yml`, and direct publish permission. No npm token or
repeated `npm login` is needed after that.

For each release, merge the intended version and changelog, then publish a GitHub Release whose
tag is exactly `v<package version>` — for example, `v0.7.0`. The workflow verifies that match,
runs the offline test and build gates, and publishes the public package with npm OIDC. A mismatched
tag fails before publication, and an existing npm version cannot be overwritten.

The release workflow does not run live E2E or read a staging key. Run `pnpm test:e2e` separately
before creating the GitHub Release when live verification is required. Use
`npm publish --dry-run` locally to inspect the package without uploading it.

## License

MIT

## Developer API helpers

These helpers require an SDK release that includes them. Check the installed declarations before using an example; use the documented HTTP endpoint if the installed release lacks the method.

```ts
const usage = await zc.getUsage({ range: '7d', view: 'both' }) // usage.totals?.amount: USD decimal string
const balance = await zc.getBalance() // { object: 'balance', available_amount: '11.34', currency: 'usd' }
const endpoint = await zc.createAgentWebhook(agentId, {
  url: 'https://receiver.example/webhook', event_types: ['run.finished'],
}, 'register-hook-v1')
// Save signing_secret securely when present; an idempotent replay can return null.
const hooks = await zc.listAgentWebhooks(agentId) // hooks.webhooks
const output = await zc.getRunOutput(agentId, sessionId, runId)
const approvals = await zc.listApprovalPage(agentId, { sessionId })
```

The workspace Files methods (`getWorkspaceFile`, `writeWorkspaceFile`,
`getWorkspaceFileContent`) are deprecated: the hosted service does not enable those routes.
Send a file to an Agent with `uploadFile`, and retrieve results by asking the Agent to publish
Artifacts and downloading those through the Artifact API. The database viewer is not a
supported production workflow. The Agent can use `agent_db` and return query results in its
reply. Method presence is not production availability. Usage stays within the current key scope
and reports spend as `amount`, a USD decimal string, on `totals`, each group and each record;
`currency` is `usd`. Bill and reconcile with `amount`: `credits` in the same response is deprecated.
`getBalance` returns the Organization balance shared by all Projects, in USD, to any Platform
key in the Organization. Page helpers retain `next_cursor` and `has_more`; replay cursors
verbatim. `getApproval` and `getCustomToolCall` read terminal as well as pending actions.

Agent webhook methods include get/update/delete, `rotateAgentWebhookSecret`, `testAgentWebhook`,
`getAgentWebhookEvent`, delivery list/detail and single/batch redelivery. Pass a stable idempotency
key to create, rotation, test and redelivery. A 202 receipt confirms queuing; query delivery
records to learn the result. For a test, pass its `receipt_id` as
`listAgentWebhookDeliveries(agentId, webhookId, { receiptId })` to get only that test's delivery.
SDK writes do not retry automatically.

`createSession` accepts `runtime_mode: 'active'` to pin the current active configuration at
creation. Omit it to resolve active configuration on later turns. `idle_compaction` preserves
false, null and omission. MCP tool overrides accept `requireConfirmation?: boolean`.

Pass an optional positive `expected_config_version` in the `updateAgent` sections object to
check the current configuration version atomically with the update. Read it from
`agent.status?.config_version ?? agent.config_version`. A mismatch returns
`409 active_config_changed` without changing the configuration. Re-read and recompute the
intended change before retrying; the precondition itself is not stored in `declared`.
Omitting it keeps last-write-wins behavior. Ownership-only changes do not increment the
configuration version. The separate `upgradeSystemPrompt` method requires its version
precondition and uses `409 config_version_changed`.

## Current production behavior

- Manual Schedule execution requires `enabled: true`, which also enables automatic firings.
  A disabled Schedule can return `triggered: true` and still be skipped. The receipt is not a
  run result; run rows can lack status/session linkage.
- Approval waiting is `agent.approval` / `requested`; `resolved` ends the approval wait.
  `agent.tool` / `blocked` ends a call without execution, with no later `end`. Reasons include
  policy denial, approval denial/timeout/cancellation, or interruption; inspect the event
  payload's `deniedReason`.
- Save each processed stream cursor with its Session ID. Pass it when reading a subsequent
  turn in that Session. No cursor means replay from the beginning, including old `run.finished`.
  REST events and post-event receipts do not supply a cursor; the last REST page has a null
  continuation token. There is no current-tail helper. Without a saved cursor, replay and
  reconstruct state or deliberately start a new conversation; do not synthesize a cursor from seq.
- First Agent deletion succeeds with 204; repeated deletion returns 404 through the public API.
  For cleanup retries, interpret 404 as absence only for a known Agent with unchanged key scope.
  Other-tenant or inaccessible resources also return 404.
- Invalid Usage parameters can return either `400 usage.invalid_query` or 422 with no business
  error type. Correct the parameters rather than retrying unchanged. Match status as well as type.

See the [public guides](https://zoowork.ai/docs/) for supported workflows. These notes do not
change SDK transport behavior or make unavailable endpoints usable.

### Apps

Use a Project Key on your backend to manage published Agent Apps. List apps with
`client.apps.list({ limit: 20 })`, or call
`client.apps.viewerSessions.create(appId, { external_user_id, role: 'contributor', parent_origin }, operationId)`
and hand the returned `embed_url` to that signed-in user. The link contains a one-time
code and should stay out of logs. Reuse the same operation ID when retrying a write.
Organization members and email invitations are managed through ZooWork.
