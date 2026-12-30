# Changelog

All notable changes to `@zoowork-ai/sdk` (formerly `@zooclaw-agents/sdk`). Dates are the
day the behaviour was verified, not the day it was written.

## 0.24.0 — 2026-12-30

- `uploadFile` sends files under `/workspace` through the Files API instead of `exec`: it uploads
  the bytes to a signed storage URL without the API key, imports them into the sandbox, then tries
  to delete the temporary stored copy. A failed delete does not change the upload's outcome, and the
  copy may stay in the project. The method, its parameters and its result are unchanged.
  Absolute paths outside `/workspace` still go through `exec`. Under `/workspace`:
  - Files can be up to 256 MiB; a larger one is rejected.
  - A path containing `..`, and a target that is a symlink or a directory, are now rejected.
  - Overwriting a file keeps its permissions, and a file that already has the same content is not
    rewritten.
  - A failed upload no longer guarantees that nothing changed at the path: if the connection is
    lost during the last step, the file may already be updated.
  - The client must be able to reach the storage host over HTTPS.

## 0.23.0 — 2026-12-29

- Add `client.mcpServers.usage` for `GET /service/v1/mcp/usage`: calls, errors and latency for the project's
  registered MCP servers, filtered by `startDate`, `endDate`, `serverId` and `agentId`
  and grouped by `day` (default), `server`, `tool` or `agent`. Dates are UTC and inclusive, up to
  90 days; the default is the last 30. For monitoring, not billing. A deployment without usage data
  returns HTTP 501 `usage_not_supported`.

## 0.22.1 — 2026-12-22

- Deprecate `wake()` and `WakeResult`. The API removed agent heartbeats and
  `POST /v1/agents/{id}/wake`, so the call now fails with HTTP 404. Use `triggerSchedule` to run an
  existing schedule immediately, or `createSchedule` with a one-shot `at` schedule. The method and
  type stay until the next major version.

## 0.22.0 — 2026-12-14

- Add `client.mcpServers` for tenant MCP registration with a Project API key: `create`, `list`,
  `get`, `update`, `refreshTools`, `enable`, `disable`, `retire` and `auditEvents`. Reference an
  active registration from an Agent with `{ type: 'registered', server_id }` in `resource.mcp`.
  Registration is available to every Platform project.
- Add `readConversationAttachment`, `streamConversationAttachment` and
  `getConversationAttachmentUrl` for files the Agent delivered to a Session. Read and stream
  automatically use the content route on `409 attachment_stream_required`. Run output artifacts
  expose the optional `conversation_attachment_id`.
- Webhooks: document the `billing_rejected` value of `run.finished` `terminal_outcome` (the run was
  refused because the account has no credits left or no active subscription; earlier runs report
  `policy_denied`), and add the optional `pause_reason` field on `schedule.paused`, set when the
  platform pauses a schedule after such a run. Types only; no behaviour change in the SDK.

## 0.21.0 — 2026-12-03

- Add Project Key Apps resources for app management, version listing and publication, comment
  threads, preview and viewer sessions, and app data operations.
- Align event pagination, SSE framing and webhook helpers with the public API. Custom-tool
  results accept both naming styles and send `is_error` and `resolved_by` on the wire.
- Vault Session requests need explicit isolation and a nonblank idempotency key. The SDK now
  checks these existing requirements before sending the request.

- Deprecate the channel methods: `listChannels`, `addChannel`, `updateChannel`, `removeChannel`,
  `startChannelSetup`, `pollChannelSetup`, `cancelChannelSetup`, `waitForChannelSetup`, and the
  Feishu-only `startFeishuSetup`, `pollFeishuSetup`, `cancelFeishuSetup` and `waitForFeishuSetup`.
  With a channel, chat messages reach the Agent without passing through the application's
  backend, so the application cannot check the sender, choose the Session's isolation, attach a
  Vault, or run its own custom tools. Connect the chat platform from your backend and create
  Sessions there instead; see
  [Sessions from a chat platform](https://zoowork.ai/docs/en/build/sessions#chat-platforms).
  The API and the methods are unchanged, and existing connections keep working.

## 0.20.0 — 2026-11-26

- Share a Platform Build Agent with `publishBuild`, `createShareLink`, `listShareLinks`,
  and `revokeShareLink`. Install a shared Agent as a read-only copy with `previewInstall`
  and `installSharedAgent`. Use `listInstalledAgents`, `getUpdateStatus`, and
  `updateInstalledAgent` to inspect and update installed copies.
  [Sharing example](examples/build-sharing.ts)
- Document confirmed Environment rebuilds, introduced in 0.19.0. Pass `confirm_rebuild: true`,
  `expected_revision_id`, and `expected_config_version` in the `retryBuildApply` options to
  approve rebuilding the Environment for the saved Build revision.

## 0.19.0 — 2026-11-26

- Read and change the model and thinking level of one Session with `getSessionModel` and
  `updateSessionModel`. `thinking: null` clears the Session's level and `model_id: null` follows
  the Agent again. Omitting `model_id` keeps the model. Setting only a thinking level fixes
  that model for the Session, except under inherited `auto` routing, which needs a `model_id`.
  Omitting `thinking` keeps the Session's own level unless the model switches, which clears it.
  Fixing the current model under `auto` routing also counts as a switch. A model fixed this way
  no longer inherits the Agent's level and uses the model default if the Session has no level of
  its own. Updates carry the last read `selection_version` and `config_version`. A mismatch
  returns 409 `task_model_changed` and the SDK does not retry.
  New exported types: `ModelThinking`, `SessionModel`, `SessionModelOption`, `SessionModelSelect`,
  `SessionThinkingUpdate`, `SessionModelReset`, `SessionModelUpdate`.
  Verified on staging on 2026-11-26 with `pnpm test:e2e:session-model`: read, set model and level,
  stale version (409), change only the level, clear it, reset, unknown model (400), and archived
  Session (409). Not verified live: the effect on a turn, and Vault, subscription and `auto`-routing
  Agents. See the [Session model check](e2e/README.md#session-model).

## 0.18.0 — 2026-11-25

- Support Platform Agent Build with `createBuildAgent`, `getBuild`, `openBuildSession`,
  `getBuildRun`, `retryBuildApply`, `listRevisions`, and `getRevisionDiff`.
  Build creation and apply retries take an idempotency key. Turn results distinguish saved,
  applied, superseded, and conflicting changes.
- Add the `examples/build-chat.ts` server and browser demo. The Project Key stays on the
  server. The example uses the existing message and SSE APIs to resume the Build chat and
  open a regular task on the same Agent.

- Correct the MCP JSDoc. `AgentResource.mcp` no longer says that only unauthenticated servers
  work: a server that needs a credential gets it from a Vault (beta). The `McpServerDeclaration`
  notes, which 0.15.0 left attached to `McpVaultAuth`, are back on `McpServerDeclaration`, and
  they cover a key that every Session shares as well as each end user's own credential.
  `VaultManagedRefreshInput` no longer says that the server keeps ZooWork-managed refresh off:
  the Engine release that opened the public Vault API (v0.2.51-release) accepts
  `refresh_owner: 'engine'`. Source-reviewed against the Engine deployment configuration.

## 0.17.0 — 2026-11-20

- Type the Agent Memory setting. `AgentResource.memory` accepts `{ dreaming: { enabled } }`, and
  `AgentRecord.memory` reports the setting in force. Consolidation is on by default; send
  `enabled: false` to stop the runtime from rewriting the Agent's Memory between turns. New
  exported type: `AgentMemoryConfig`. Untyped `createAgent` calls already passed the field
  through; typed ones no longer fail to compile.
- Type the channel interaction settings. `addChannel`, `updateChannel` and `startChannelSetup`
  accept `allow_from`, `group_allow_from`, `require_mention` and Feishu `topic_followup` (new
  exported type `ChannelInteractionInput`); `updateChannel` also takes `expected_config_version`.
  `AgentChannel` types `channel_id` and `interaction_settings` (`ChannelInteractionSettings`). The
  `updateChannel` JSDoc no longer says `allow_from` is write-once.
- Correct the Vault notes: a retried delete answers 204 again; archiving refuses only the MCP calls
  that need the credential; an `mcp_oauth` token rotation needs `expires_at`. Correct the cron
  JSDoc: the API does not reject macros or `CRON_TZ=`, they are just not the supported form.
  Document the ZIP backslash rule on `uploadSkill`, and the `terminal_outcome` values on
  `WebhookRunFinishedData`, including `approval_rejected`.
- README: wait for `running` in the quickstart, state that Project keys upload Skills, and add the
  custom tool limits, MCP `context`/`permission` notes and an Errors section.
- Support terminal (`end_turn`) custom tool results. `resolveCustomToolCall` accepts optional
  `endTurn`, `CustomToolResultEvent` (`user.custom_tool_result`) accepts optional `end_turn`,
  `CustomToolUse` / `customToolUse()` surfaces `endTurn`, and `WebhookRunFinishedData` types
  optional `turn_end_reason`. Passing `endTurn: true` / `end_turn: true` stops further LLM
  turns once all tool calls in the current batch finish, timeout, or cancel (`isError: true`
  remains orthogonal). On Session events, `run.finished` reports `status: 'succeeded'` and
  `turnEndReason: 'custom_tool'` (or `'yielded'` when `sessions_yield` also fired); on
  Webhooks, `run.finished` carries `data.turn_end_reason: 'custom_tool'`, while a turn where
  `sessions_yield` takes precedence emits `run.yielded` instead of `run.finished`. Shipped on
  Engine `v0.2.61-release`; the public custom-tool contract remains source-reviewed and awaits
  live deployment verification.

## 0.16.0 — 2026-11-16

- Type Usage spend. `UsageResult.totals`, and each entry of `groups` and `records`, are now
  `UsageSpend` with an optional `amount`: a USD decimal string that is not rounded to cents.
  `UsageResult.currency` is `'usd'`. New exported type: `UsageSpend`. `UsageSpend.credits` is
  typed and marked `@deprecated`: the service still returns it, but it is an internal accounting
  unit, so bill, display and reconcile with `amount`. `totals` was untyped before, so
  code that asserts it to an interface (`usage.totals as MyTotals`) may need an index signature
  or an `unknown` step. Source-reviewed against the claw-interface Usage change; the fields are
  optional because a deployment without that change does not return them.

## 0.15.0 — 2026-11-09

Additive types, one new optional request filter, the beta Vault surface and documentation
corrections. Source-reviewed against Engine and the claw-interface Vault routes. The public Vault
two-user acceptance (the public two-user profile of both the TypeScript and Python SDKs) passed on
staging against Engine `v0.2.50-beta.3` (zooclaw-engine Actions run 42192283178), with the SDK
and outer cleanup completed. Production enabled the public Vault API on 2026-11-09 (Engine
v0.2.51-release, claw-interface service-v0.18.57-release); Engine's own production canary passed,
but this SDK has not been run against production.

- `AgentResource.skills` entries now require `skill_id`. The service already rejected `name`-only
  entries with `400 invalid_request`, so this only moves that failure to compile time. Document
  that create-time entries stay on the version resolved at creation and that an entry with `name`
  makes the list the Agent's exact Skill set.
- Correct the `AgentStatus` documentation. `actual_state` no longer reflects channel health: an
  enabled Agent with a rendered config reports `active`, so an API-only Agent no longer stays
  `activating`. The `channels` counts are legacy placeholders (`0`, `0`, `null`). Keep gating on
  `desired_state`; `waitUntilRunning` already does.
- Add optional `AgentStatus.agent_desired_state` (the Agent's own switch) and
  `AgentStatus.computer_desired_state` (its Computer's state). `desired_state` remains the
  combined value.
- Add optional `SessionRecord.skill_config_version`, `SessionRecord.isolation` (`shared` unless
  the Session was created with another `isolation`) and `SessionRecord.queue`, a read-only
  queue-mode projection on `getSession`. New exported type: `SessionQueue`.
- `listAgentWebhookDeliveries` accepts `receiptId`, sent as `receipt_id`. Pass the `receipt_id`
  of a `testAgentWebhook` receipt to find that test's delivery.
- README: schedule definitions remain after `stopAgent` and `deleteAgent`, but fires are skipped
  while the Agent is stopped or deleted, with `schedule.skipped` reason `runtime_stopped`.
- Owner credential boundary: Session isolation (`isolation: "session"`) separates a Session's
  sandbox workspace, Memory, Artifacts and file references. It does not isolate the Agent owner's
  platform identity, GitHub and browser logins, or model billing permissions: model-driven code in
  the sandbox can still use the owner's credentials for these. MCP credentials stored in a Vault
  are not placed in the sandbox's environment variables. Session isolation is not
  owner-credential isolation.
- **Beta: Vault.** Available in the ZooWork production environment. An account or environment
  where Vault is not enabled still fails with `VaultBetaUnavailableError` (404
  `service_api.not_found`, or 400 `vault.session_fields_unavailable` on `createSession`), with the
  server code kept in `type`. Behaviour and fields may change before general availability. Unit-tested offline
  against the claw-interface Vault routes and accepted on staging (see above).
  - `McpServerDeclaration.auth` (`{ type: 'vault' }`, new type `McpVaultAuth`) declares an MCP
    server that uses the Session's Vault credential. Engine uses Vault credentials only for
    servers that declare it; such a server must not set `credential`.
  - Vault and credential management: `createVault`, `listVaults`, `getVault`, `updateVault`,
    `archiveVault`, `deleteVault`, `createVaultCredential`, `listVaultCredentials`,
    `getVaultCredential`, `updateVaultCredential`, `archiveVaultCredential`,
    `deleteVaultCredential`, `validateVaultCredential`. Writes take `{ idempotencyKey }`, plus
    `revision` (sent as `If-Match`) where the resource has one; validate takes neither.
  - `createSession` accepts `isolation` and the Vault fields `vault_ids`, `credential_bindings`,
    `external_user_ref` and `vault_binding_options`. With Vault fields, `isolation` and the
    idempotency key are required by type. `SessionRecord` gains `project_id`, `vault_ids` and
    `vault_binding`. New type: `SessionCreateInput`.
  - `revokeSessionVaultBinding`, `createVaultOffboarding` and `getVaultOffboarding`.
  - `ZooworkError.code`: the top-level string `code` of the error body, read from the whole body.
    It is the server's code, not a Node.js system error code. `vaultSessionErrorCode` uses it, so
    an envelope longer than the 600-character `bodySnippet` still yields the dotted code; a
    top-level code it does not know falls through to `type`. An error without `code` (built by an
    older copy of this SDK, or by hand) still has its `bodySnippet` parsed as a fallback, which
    only works while the body fits in the snippet. `isVaultBetaUnavailable`, `createSession` and
    the Vault routes' 404 `service_api.not_found` mapping accept the code in either `code` or
    `type`.
  - `ZooworkError.type` is always a string. An empty `error.type` no longer hides the top-level
    `code`. A numeric (or boolean) code is kept verbatim as its string form (`42` becomes `"42"`,
    previously the number itself); `code` holds only string codes. An object or array in either
    place is no longer copied into `type`.
  - Helpers: `isVaultBetaUnavailable`, `vaultSessionErrorCode` (accepts both
    `vault_binding_revoked` and `vault.binding_revoked` spellings), `vaultCredentialHealthState`
    (an unknown state reads as `unknown`), and `VAULT_SESSION_ERROR_CODES`.

## 0.14.0 — 2026-10-29

- Live smoke and thinking tests now default to the platform default model (the catalog row whose
  `default_for` includes `model`) instead of the first catalog row, which sorts alphabetically.
  They fall back to the first eligible row when no default is marked. `--model` still overrides.
- Ship `dist/AGENTS.md`, a short guide for coding assistants working in a project that installs this
  package. The public docs describe the newest release; the guide tells an assistant to check a
  method against the installed `*.d.ts` and `CHANGELOG.md`, and to tell the user when the docs rely
  on something the installed version lacks instead of upgrading or working around it silently. In
  an eval of projects pinned to 0.10.2, such a guide took Codex from 0/9 to 8/9 on reporting the
  gap and kept Claude Code at 9/9 (zoowork-sdk-skills#40).
- Add `getBalance()` for `GET /service/v1/balance`. It returns the Organization balance shared by
  all Projects as a USD decimal string (`available_amount`), the same amount the Platform Billing
  page shows. Any Platform key in the Organization can read it; Work service tokens receive
  `service_api.not_found`.
- Require Node.js 22 or later (`engines.node` is now `>=22`). Node.js 20 reached end of life on
  2026-04-30 and was not patched by the 2026-10-21 Node.js security release. The SDK does not use
  any Node.js 22-only API, so Node.js 20 may still run it, but that line is no longer tested or
  supported. CI now tests Node.js 22, 24 and 26.

## 0.13.0 — 2026-10-23

- Make the deprecated engine-only event lane visible in the types (#58). `listEvents`,
  `listEventsPage`, `listAllEvents` and `streamEvents` now have a cursor overload and a
  `@deprecated` overload for `after`, so editors strike through `{ after: ev.seq }`. That call
  reads a lane whose numbering differs from the unified `seq` and which omits your inputs, so it
  silently skips and renumbers events. Use `cursor`.
- `listAllEvents` accepts `cursor` and starts the unified walk after it. A walk that starts from
  a cursor never falls back to the `after` lane. Passing both `cursor` and `after` throws a
  `TypeError` before any request.
- Type-level change: an options object that sets both `cursor` and `after` no longer compiles,
  matching the server, which rejects that combination with `400 invalid_request`. A variable
  typed `{ after?: number; cursor?: string }` also no longer matches either overload; narrow it
  to one lane. New exported types: `EventCursorPosition`, `LegacyEventPosition` (deprecated),
  `ListEventsOptions`, `ListAllEventsOptions` and `StreamEventsOptions`.
- Document that `SessionEvent.seq` orders events but is not a resume position, and that
  `SessionEvent.cursor` is set only on streamed events.
- `examples/capability-probe.ts` and `examples/surface-probe.ts` resume turns with `cursor`
  instead of passing a unified `seq` as `after`.

## 0.12.0 — 2026-10-14

- Add the Agent default thinking level (Managed API `model.thinking`, live in production from
  Engine `v0.2.33-release`). New exported types `ThinkingLevel`
  (`'off' | 'low' | 'medium' | 'high' | 'max'`), `AgentModelUpdate` and `AgentUpdate`.
  `AgentResource.model.thinking` accepts a level or `null`. `null` in an update clears it, and
  `{ model: { thinking: null } } satisfies AgentUpdate` type-checks without `primary`.
- `ModelInfo.thinking` types the new `GET /v1/models` field `{ default, levels }`, which lists the
  levels a model honours as named. A level a model does not list resolves to the nearest one.
- `SchedulePayload.thinking` overrides the Agent's level for an `agentTurn` job. On update,
  omitting it keeps the stored value and `null` clears it.
- Additive only. Existing calls and types compile unchanged.

## 0.11.1 — 2026-10-04

- `uploadFile` no longer runs `chown` on the uploaded file or on directories it creates. The
  sandbox workspace mount does not enforce ownership, and a staging check showed the Agent's
  edit and write tools modify uploaded files without it. Existing calls remain compatible.

## 0.11.0 — 2026-10-04

- Add `uploadFile(agentId, path, content)`, which copies a file into an Agent's sandbox through
  `exec` and verifies its SHA-256 there. Verified against staging on 2026-10-04 with files up
  to 3 MiB.
- Deprecate `getWorkspaceFile`, `writeWorkspaceFile` and `getWorkspaceFileContent`. The hosted
  service does not enable the workspace Files routes, so these calls fail with HTTP 501 or 502
  ([ecap #4006](https://github.com/SerendipityOneInc/ecap-workspace/issues/4006)). The methods
  remain callable.

## 0.10.2 — 2026-10-04

- Accept `project` in `uploadSkill` for named Project keys.
- Clarify Skill registry read/write scopes, version publishing, and Agent bindings for Platform keys.
- Existing calls remain compatible. Project-scoped uploads require service-side support; this SDK release does not deploy the service.

## 0.10.1 — 2026-10-03

- Correct production availability guidance for Files, Database viewer, Schedules and Agent configuration updates.
- Clarify approval and blocked tool events, stream cursor recovery, repeated deletion and Usage validation.
- Link to the public developer documentation.
- Documentation and comments only; no runtime or public API changes. Existing service limitations remain.

## 0.10.0 — 2026-10-03

- Add Files, read-only Agent Database, Usage, Run Output, action paging/detail and Agent webhook management helpers.
- Add typed MCP confirmation, active Session creation and configuration concurrency metadata.
- Align onboarding and capability examples with Platform Project keys.

### Known service and documentation limitations

Verified against production on 2026-10-03; these are not resolved by this SDK release:

- Workspace Files read/write APIs return HTTP 502 with both Platform and legacy keys ([ecap #4006](https://github.com/SerendipityOneInc/ecap-workspace/issues/4006)).
- Legacy keys cannot update or remove visible global Skill assignments on their own Agents; Platform keys succeed ([ecap #4007](https://github.com/SerendipityOneInc/ecap-workspace/issues/4007)).
- Published Authentication URLs redirect to Quickstart, including the AI Markdown entry ([docs #56](https://github.com/SerendipityOneInc/zoowork-agents-docs/issues/56)).
- Agent Database reads depend on deployment support. The production viewer was disabled, so its successful read path has not been validated.

## 0.9.0 — 2026-10-01

### Added

- **Webhook receiving.** `verifyWebhookSignature` and `unwrapWebhook` check a delivery's Standard
  Webhooks signature over the raw body and hand back the envelope; `signWebhook` is exported so a
  receiver can build a delivery for its own tests. The HMAC is WebCrypto, so the zero-runtime-
  dependency guarantee holds and the functions are `async`. Headers can come from a fetch
  `Headers`, a record in any casing, or Node's `IncomingHttpHeaders`. Failures throw
  `ZooworkWebhookError` with a machine-readable `code` and a message that carries no secret,
  signature or body.
- **Rotation without a deploy.** `ZOOWORK_WEBHOOK_SECRET` accepts several secrets separated by
  whitespace or commas, and a delivery signed under any of them verifies — the sender double-signs
  for the length of the window. The Python SDK reads the variable identically, so one deployment's
  configuration serves both. A `secret` passed explicitly is never split.
- **The webhook event vocabulary.** `WEBHOOK_EVENT_TYPES` lists the sixteen types Engine
  delivers today, with a `data` shape per type behind `WebhookEventFor<T>` and
  `knownWebhookEvent()`. `WEBHOOK_SCHEDULE_CONFIG_EVENT_TYPES` declares the five schedule
  configuration events for schedule configuration changes. A type the release does not know
  passes through with its raw `type` and `data` instead of throwing, so a receiver stays
  forward compatible.
- Fixed cross-language signing vectors in `src/__vectors__/webhook-vectors.json`, copied verbatim
  from Engine's `packages/webhook-signing` and asserted three ways (an independent WebCrypto
  computation, the recorded JSON, and this SDK). They are the compatibility contract with the
  official `standardwebhooks` libraries; adding a vector is fine, editing one is not.

### Fixed

- `streamEvents()` cancels and releases its response reader when a consumer exits early,
  including a loop that stops at `run.finished`. This prevents an open SSE connection from
  keeping a Node.js consumer alive after its turn has completed.

### Changed

- Local E2E checks accept Platform Project keys. Production checks require an explicit URL
  and confirmation, and record their scope separately from staging checks.
- Live smoke tests select only selectable catalog models.

## 0.8.0 — 2026-09-20

### Added

- Model catalog lifecycle metadata, including `selectable` and replacement hints.
- Deleted Session tombstones in filtered cursor pages through `includeDeleted`.
- Agent declaration fields for global-Skill opt-out and named user timezones.

### Changed

- Model-selection examples now reject non-selectable catalog rows; selecting one can return
  `409 model_not_selectable`.

## 0.7.0 — 2026-09-14

### Added

- **Application-executed custom tools.** Agent resources can declare `custom_tools`; event
  helpers expose requested calls; and the client can list pending calls, resolve a call, or
  post typed `user.custom_tool_result` content.
- **Filtered cursor session listing.** `listSessionPage()` adds the channel, surface,
  runtime-mode and archive-filtered cursor lane without changing the existing numeric-page
  behavior of `listSessions()`. Session archive and delete operations are also exposed.

### Changed

- **MCP configuration now covers runtime context and permissions.** Types include metadata
  context, a server permission default, exact per-tool overrides, and trailing-prefix tool
  policy selectors.
- **Channel contracts include direct DingTalk configuration and Feishu document capability
  state.** Callers can inspect provider, sync, missing-scope and approval-state details from
  returned capabilities.

## 0.6.0 — 2026-09-11

### Changed

- **Breaking: `listAgents()` now resolves to an `AgentPage`, not an array.** Read `.data`
  for the current page. The SDK preserves `page`, `page_size`, and `total`, and derives a
  numeric `next_page` (`null` at the end). Existing one-page callers should replace
  `const agents = await zc.listAgents(opts)` with `const { data: agents } = await zc.listAgents(opts)`.
- **Agent lists support automatic and manual pagination.** Use
  `for await (const agent of zc.listAgents(opts))`, or `page.hasNextPage()` /
  `page.getNextPage()`. Resolved pages are async iterable and provide `iterPages()`.
  Later requests preserve the original label filters; early loop exit stops further fetches.
- Missing, invalid, or non-advancing agent pagination metadata now raises an error instead
  of hiding a partial result. The API's fixed 100-item numeric pagination is unchanged.
  Cross-page behavior is verified with synthetic offline HTTP tests; the live release
  smoke covers one Agent/Session turn and cleanup, not a 101-agent pagination walk.

## 0.5.2 — 2026-09-04

### Documentation

- **`SessionRecord` now describes the response fields the API actually returns.**
  `createSession()` returns the legacy `status: "running"` field without `run_status`;
  later reads expose the latest run state through `run_status`, while `status` is nullable
  and is not the run outcome. This changes the JSDoc emitted in the published declaration
  files; runtime code and TypeScript signatures are unchanged.

## 0.5.1 — 2026-08-31

### Added

- **`ZooworkError` keeps the evidence: `contentType`, `bodySnippet`, `cfRay`, `requestId`,
  `retryable`.** A production `postEvents` failure surfaced as `HTTP 502, type: undefined`
  and cost the reporter a day of black-box contrast experiments (2026-08-30,
  `notes/probes/system-message-cold-session-probe.mts`): the edge replaces an origin 502/504
  body wholesale with a branded `text/html` page, so no JSON envelope ever reaches the SDK —
  and 0.5.0 then dropped the only three facts that survived. Now every transport error keeps
  the response `Content-Type`, the first 600 characters of the raw body, and the `cf-ray`
  header (present on JSON errors too, verified 2026-08-31) — the id to quote when reporting
  a gateway failure. `requestId` reads `request_id` from either error envelope once the
  server starts sending one; today it is usually absent. `retryable` is a transport-class
  hint (`408/429/502/503/504`): it says the failure class tends to pass, not that a replay
  is safe — pair it with `idempotency_key` before looping on it.
  SDK-synthesized wait timeouts keep `retryable: false`: they report that the caller's own
  polling budget expired, not that an HTTP 408 came back from the service.

### Changed

- **The fallback error message names what actually came back.** A non-JSON error body used
  to read a bare `HTTP 502`; it now reads
  `HTTP 502 (text/html; charset=UTF-8) [cf-ray a338c539…]`. Messages parsed from a server
  envelope are unchanged — keep matching on `type`/`status`, never on message text.
- **`streamEvents` raises the same enriched envelope** on a non-ok response instead of the
  bare `events stream HTTP <status>` string, so SSE failures are diagnosable the same way.
- **A structured `detail` object no longer stringifies into the message.** The agents-family
  envelope may carry `detail` as an object; it previously became the literal message
  `[object Object]`, now it falls through to the status line and stays readable in
  `bodySnippet`.

## 0.5.0 — 2026-08-28

### Added

- **The QR flow now covers WeCom and WeChat, not just Feishu** — gateway PR #3512 shipped
  `/channels/{wecom,weixin}/{setup,poll,setup-cancel}`, and 0.4.x had no way to call them.
  Four platform-taking methods replace the four Feishu-only ones:
  `startChannelSetup(agentId, platform, input?)`, `pollChannelSetup`, `cancelChannelSetup`,
  `waitForChannelSetup`. New types `ChannelSetupInput`, `ChannelSetupSession`,
  `ChannelPollResult`, `GuidedSetupPlatform` (`'feishu' | 'wecom' | 'weixin'`) and
  `AddChannelPlatform`.
- **`startFeishuSetup` / `pollFeishuSetup` / `cancelFeishuSetup` / `waitForFeishuSetup` still
  work** — they now delegate to the platform-taking versions. `FeishuSetupInput` and
  `FeishuPollResult` are aliases of the new names; `FeishuSetupSession` narrows
  `ChannelSetupSession` to the one platform that always answers `verification_uri_complete`.
  Only the message text of a thrown timeout/abort changed (it names `waitForChannelSetup` and
  the platform); `status` and `type` are unchanged.

### Documentation

- **`ChannelPlatform` gains `'weixin'`, and WeChat is no longer described as unbindable.**
  0.3.2–0.4.2 said WeChat "answers `400 channel.weixin_setup_required`, naming a QR flow this
  API does not expose". The flow exists now; that error is a signpost to it, not a dead end.
  `addChannel` still refuses WeChat, so `AddChannelPlatform` is the type that lists what it
  takes.
- **Per-platform shapes, staging-verified 2026-08-28** (`notes/probes/channels-guided-probe.mts`):
  Feishu answers `verification_uri_complete` + `poll_interval: 5`, `expires_in: 600`; WeCom and
  WeChat answer `qrcode_url` with no `poll_interval` and `expires_in: 300`; WeChat's
  `qrcode_url` may be an inline `data:image/…` payload rather than a URL. WeChat reads only
  `dm_policy` and only `'open'`/`'disabled'` — `'allowlist'` is
  `400 channel.allowlist_unsupported` — pins the account to `'default'`, and ignores anything
  else in the body. Cancelled sessions 404 per platform:
  `channel.{feishu,wecom,weixin}_session_not_found`.

## 0.4.2 — 2026-08-25

### Documentation

- **`addChannel` is idempotent, not an upsert — 0.3.4 said the opposite.** Re-posting an
  identical body for the same `platform` + `account` replays the binding you already have and
  answers `201` again; that same pair with a **different** `config` answers
  `409 channel.conflict`. Rotating credentials therefore means `removeChannel` and then a
  fresh `addChannel` — a plain re-add fails. The earlier note came from re-posting the same
  body, where a replay cannot be told apart from an overwrite; the conflict path was measured
  on staging 2026-08-25. No signature or behaviour change.

## 0.4.1 — 2026-08-25

### Internal

- **Trailing slashes are stripped from the base URL by a scan rather than `/\/+$/`.** Same
  output for every input; the regex retried at every start position on a long run of
  slashes, which CodeQL flags as polynomial. Nothing hostile reaches it — the input is the
  caller's own base URL — so this closes an alert rather than a vulnerability.

### Documentation

- **`account` on `addChannel` / `startFeishuSetup` now documents what it actually is.** It
  names a binding and is part of its identity — `updateChannel` and `removeChannel` look a
  binding up by `platform` + `account`, and nothing renames one. The four constraints, all
  staging-verified 2026-08-25:
  - the name is unique per USER across every agent, not per agent;
  - `'default'` is usually taken already by a binding the app made, which this API will not
    adopt — it answers `409 channel.conflict`;
  - the format is `^[a-z0-9][a-z0-9_-]{0,63}$` plus three reserved words, and nothing is
    normalized for you;
  - this SDK cannot pre-check a name, because `listChannels` is scoped to one agent while the
    constraint spans the whole account.
- **`startFeishuSetup` warns that a name clash surfaces after the scan.** Approving the QR
  registers a new app in the Feishu workspace before the binding is written, so a clash costs
  a scan and leaves that app behind; retrying under the same name repeats both.

No runtime change — comments only.

## 0.4.0 — 2026-08-25

### Changed (breaking)

- **Renamed to `@zoowork-ai/sdk`.** The package, exports, and environment variables all
  move from the ZooClaw name to ZooWork, with no compatibility aliases:
  - Install `@zoowork-ai/sdk` instead of `@zooclaw-agents/sdk`.
  - `createZooclawClient` → `createZooworkClient`; `ZooclawClient`, `ZooclawError`,
    `ZooclawAuth`, `ZooclawConfig` → `Zoowork*`.
  - `ZOOCLAW_API_KEY` / `ZOOCLAW_BASE_URL` → `ZOOWORK_API_KEY` / `ZOOWORK_BASE_URL`.
- Server-side identifiers and resource names remain opaque.

## 0.3.4 — 2026-08-25

### Fixed (documentation)

- **`config` keys are documented per platform**, which is what a caller actually needs:
  `slack` takes `{ botToken, appToken }` (socket mode needs the app-level token too),
  `wecom` takes `{ botId, secret }`, `feishu` takes `{ appId, appSecret, domain }` when you
  skip the QR flow. They are camelCase; other keys are stored and ignored.
- **`ChannelPlatform` explains why only Feishu has a QR flow here**, because the two absences
  are different. Slack structurally cannot have one — a Slack app is created by a person and
  its tokens only exist in that person's browser, so guided setup anywhere ends in the same
  two tokens you pass to `addChannel`. WeCom's flow exists in the product but is not exposed
  on this API yet.

## 0.3.3 — 2026-08-25

### Changed

- **`ChannelPlatform` is `'feishu' | 'slack' | 'wecom'`.** 0.3.2 also listed `'mattermost'`,
  which is the deployment's own internal connection rather than something an API caller binds;
  it is filtered out of `listChannels` server-side and does not belong on this surface. The
  type stays widened with `(string & {})`, so nothing that compiled before stops compiling.

## 0.3.2 — 2026-08-25

Probed the platform axis, which 0.3.1 had not: the routes only name Feishu, but `platform`
is a free string and the server knows more than one.

### Added

- **`ChannelPlatform`** — `'feishu' | 'slack' | 'wecom' | 'mattermost'`, widened with
  `(string & {})` so a platform that ships later needs no SDK release.

### Fixed (documentation)

- **Slack and WeCom bind through `addChannel`** — 0.3.1 read as though channels meant Feishu.
- **A Mattermost binding is invisible.** It binds, updates and removes normally, but the server
  filters it out of every `listChannels` response, so an empty list is not proof nothing is bound.
- **WeChat cannot be bound here.** `weixin`/`wechat` answer `400 channel.weixin_setup_required`
  naming a QR flow this API does not expose. Any other platform name answers
  `400 channel.invalid_request`.
- **`addChannel` is an upsert**: the same `platform` + `account` twice answers 201 again and
  overwrites, rather than conflicting.
- **`removeChannel` is idempotent, `updateChannel` is not** — removing an absent binding is
  `200 { ok: true }`; updating one is `404 channel.not_found`.
- `dm_policy: 'pairing'` is rejected with `400 channel.pairing_unsupported`.

## 0.3.1 — 2026-08-25

Channels, verified. 0.3.0 shipped the surface ahead of the deployment; this replaces its
guesses with what staging actually answered on 2026-08-25 (11 recorded fixtures, 10 new
response-contract tests). No signature changed — the corrections are in the docs and the
tests, and two of them would have cost you a debugging session:

### Fixed (documentation and contract, not behaviour)

- **`addChannel`'s 201 means STORED, not WORKING.** Credentials are not validated at bind
  time: bogus ones still answered 201 with `health: 'unknown'` / `status: 'configured'`, and
  only turned `health: 'unhealthy'` / `status: 'error'` moments later. Read the verdict from a
  follow-up `listChannels`.
- **`waitForFeishuSetup` does not return a terminal status for a session that stopped
  existing.** A cancelled session answers `404 channel.feishu_session_not_found`, which the
  helper surfaces as a thrown `ZooclawError` — 0.3.0's docs implied every ending came back as
  a value. Whether natural expiry takes this path or reports `status: 'expired'` is still
  unobserved; handle both.
- Three distinct 404 codes documented (`channel.feishu_session_not_found` /
  `channel.not_found` / `service_api.not_found`), plus the tell for a deployment that lacks
  the routes entirely: the engine passthrough envelope `{error:{type:'not_found'}}` instead of
  this family's `{code, detail}`.
- Observed defaults recorded: `expires_in: 600`, `poll_interval: 5`; `enabled: false` moves
  `status` to `'disabled'` and resets `health`; `brand: 'lark'` really does switch the URI host
  to `open.larksuite.com`.

## 0.3.0 — 2026-08-25

The surface, published the day the gateway release reached staging. Verified in 0.3.1.

### Added

- **Channels.** Bind chat platforms to an API-created agent: `listChannels`, `addChannel`
  (explicit platform config), `updateChannel`, `removeChannel`, and the Feishu/Lark QR device
  flow — `startFeishuSetup` / `pollFeishuSetup` / `cancelFeishuSetup` plus `waitForFeishuSetup`,
  which drives the poll loop at the server's suggested interval, returns every terminal
  outcome (`success` / `expired` / `denied` / `error`) instead of throwing on the human ones,
  and bounds in-flight polls the way `waitUntilRunning` does. New types: `AgentChannel`,
  `AddChannelInput`, `UpdateChannelInput`, `FeishuSetupInput`, `FeishuSetupSession`,
  `FeishuPollResult`. On gateway deployments without the channels release every route here
  answers 404.
- `deleteAgent` doc: it is a soft delete, and on channel-capable gateways a successful delete
  best-effort disables the agent's bound channels (cleanup failures never gate the delete).

## 0.2.1 — 2026-08-25

### Changed

- **`DEFAULT_BASE_URL` now points at the production API** (`https://clawapi.ecap.gsmo.ai/service/v1`).
  A client with no `baseUrl` and no `ZOOCLAW_BASE_URL` — the recommended setup — now reaches
  production, which is where API keys are issued. Verified end to end on 2026-08-25: create →
  start → session → a real model turn → replay, all against production with a production key.
  If you were relying on the previous default while pointing at another deployment, set
  `ZOOCLAW_BASE_URL` (or pass `baseUrl`) explicitly.

## 0.2.0 — 2026-08-19

Everything below was verified against staging on 2026-08-19: input echo with the
`processedAt` lifecycle, cursor pagination, `pse1:` stream resume, idempotent retry dedup,
full-object receipts, and `max_tokens` visibly capping a reply.

### Added

- **Unified event history.** The events read surface now carries your own inputs
  (`user.message`, `user.interrupt`, `user.tool_confirmation`, `system.message`) alongside
  engine events — the log alone renders the whole conversation: `listAllEvents` follows the
  server's `next_cursor`/`has_more` pagination (and still walks `after` against servers
  without it), `listEvents`/`streamEvents` accept `cursor`, `listEventsPage` returns one page
  with its pagination fields for hand-paging, streamed events carry a `cursor` resume token,
  and events expose `id` and `processedAt`. `PUBLIC_INPUT_EVENT_TYPES` is exported next to
  `SESSION_EVENT_TYPES`. Passing `after` anywhere selects the deprecated engine-only lane.
- **Event-level idempotency on `postEvents`** — give each event an `idempotency_key` and
  timeout retries stop double-delivering; accepted events come back as full event objects
  (`PostEventReceipt`).
- **`resource.model.max_tokens`** — output-token cap per model request, passed through on
  create and config PUT and enforced by the platform.

## 0.1.0 — 2026-08-17

**Breaking.** A trim, not a feature release: four pieces of `createAgent`'s surface either
raced the platform or answered 404, so they are gone rather than documented. The minor bump is
the surface change; nothing new was added.

### Removed

- **`resource.warm`** — pre-warming the agent-scope sandbox at create races the platform's
  credential injection (verified 2026-08-16, `zooclaw-engine#791`): the sandbox can come up
  before the built-in-skill credentials land, and the env snapshot never refreshes, leaving
  those skills permanently broken in that sandbox. Removing the parameter makes the race
  unreachable instead of documenting it. `createAgent` also strips `warm` at runtime, so a JS
  caller bypassing the types cannot resurrect it.
- **`resource.onboarding`** — the interactive onboarding interview is never what an API caller
  wants. `createAgent` now always sends `onboarding: false`, and strips a caller-supplied value
  at runtime alongside `warm`.
- **`putCredential()` / `listCredentials()`** — both answer 404 through the gateway. The
  platform seeds model credentials itself at create; there is no supported way to store your
  own or your end users' third-party credentials, so the methods no longer imply one.

### Changed

- **`createAgent(input)` takes `ownership` as optional.** The gateway derives the tenant
  anchors from your API key, so `{ resource }` is the whole input. The field is kept for
  callers that reach the engine without the gateway.
- **`AgentResource` no longer carries an `[k: string]: unknown` index signature.** Unknown
  fields are a type error now instead of passing silently — which is how `warm` and
  `onboarding` would otherwise have kept compiling after removal.

## 0.0.6 — 2026-08-14

Three engine surfaces that landed this week — the system-prompt pin, the artifacts control
plane, and outcome-gated cron — plus one new wire field. Everything below was driven live
through the `/service/v1` gateway on 2026-08-14 and is pinned by re-recorded fixtures.

### Added

- **`getSystemPrompt(agentId)` / `previewSystemPrompt(agentId, input)` /
  `upgradeSystemPrompt(agentId, input)`** — the pin as declared and the rendered template in
  effect; deterministic assembly of the exact prompt for given runtime facts, without touching
  a session (13 `slot_hashes`, `transcript` always `[]`); and the one write that moves the pin.
  `resource.system_prompt` is typed on `AgentResource` (`{source:'platform',version}` |
  `{source:'custom',base_version,template}`): a fresh create pins the active platform version
  on its own, the pin never follows later activations on its own, and on PUT the section is
  REPLACE-ON-WRITE like `tool_policy`. `upgradeSystemPrompt` is a real CAS —
  `expected_config_version` must be current or the answer is `409 config_version_changed`
  (both directions recorded as fixtures). The route uses the `{id}:verb` grammar, which the
  gateway blocked until fix #3387 landed the same day this shipped — on older gateway
  deployments this one method answers a gateway 404.
- **`listArtifacts` / `getArtifact` / `downloadArtifact` / `deleteArtifact`** — the control
  plane over files the Agent added to its Artifact library during a turn.
  These routes demand `owner_uid`+`org_id` selectors
  and the gateway does not inject them, so the SDK derives both from the agent's own projection
  and caches them per agent — the first artifact call costs one extra GET. `listArtifacts`
  returns the page VERBATIM (`{artifacts, page, has_more}`): unlike `listEvents`, this list
  says when it truncated, and flattening it away would have re-created that bug. The colon in
  `:download` goes RAW on the wire — this family matches the literal colon, the opposite of
  the environments family's `%3A`.
- **`OutcomeConfig`** on `SchedulePayload.outcome` and `AgentResource.outcome` — the
  evaluate-revise-finalize gate for unattended cron fires (`command` or `rubric` evaluator,
  `maxIterations` 1–5, `publish: after_satisfied | always | never`). Stored verbatim, no
  defaults injected; a job-level value overrides the agent default and an explicit `null` opts
  the job out. Cron fires only.
- **`EnvironmentVersionRecord.base_template_ref`** — new on the wire this week: the exact
  base-image build a version layers on.

### Changed

- Response fixtures re-recorded against staging 2026-08-14. Count-pinned assertions
  (global skill catalog, org environment list) now assert against the recording instead of a
  number that drifts.

## 0.0.5 — 2026-08-10

### Added

- **`listAgents(opts?)`** — `GET /agents` with `label.*` filters and `page`, unwrapping `{agents}`.
  `{ labels: { workspace_id: '…' } }` resolves a ZooClaw chat-URL workspace id to its agent — the
  missing "get your agent_id with nothing but your key" step.
  Scope is the engine's `owner_uid AND org_id`, so an agent a colleague created in your org is
  fetchable by id but absent from your list. Page size is fixed at 100 by the engine.
  Verified against staging on 2026-08-10, the day the gateway opened collection-level `GET /agents`
  (it had answered `404 service_api.not_found` until then — FEEDBACK #16).

## 0.0.4 — 2026-08-07

The Developer Preview surface goes from "agents and sessions" to the whole management plane, and
**eight response types are corrected against real recorded staging responses**. If you read any of
the fields in the table below, read that section before upgrading — the corrections are the point of
this release, and one of them was an infinite loop.

Still a patch bump: the version stays in 0.0.x until the first formal release, so the number does
not signal stability. Treat the response-shape section as breaking regardless of what the number says.

### Response shapes corrected

Every one of these was found by driving the real API, not by reading a spec. Each row is what the
SDK's type promised, what the server actually sends, and what it cost the caller.

**1. `ScheduleRecord` had `schedule` and `sessionTarget`. The server sends neither.**
The read shape and the write shape are different documents. The cadence you sent as
`schedule: { kind: 'cron', expr }` reads back at `scheduleSpec.cronExpressions[0]`; the target you
sent as `sessionTarget: 'isolated'` reads back at `execution.kind`; and `scheduleId` is the
fully-qualified `cron/{computer_id}/{agent_id}/{schedule_id}` — the id you chose is `name`.
_Caller impact:_ `record.schedule.expr` was `undefined`, and passing `record.scheduleId` back to
`getSchedule` built a path that could not resolve.

**2. `updateSchedule` promised a `getSchedule` → `PUT` round trip and stripped only one field.**
The real body is refused for **six**: `execution`, `originMetadata`, `creatorPrincipalRef`,
`contextSnapshot` and `sessionTarget` are `400`, and `scheduleSpec` is worse (see 3). All six are now
`never` in `ScheduleUpdate` and stripped at runtime, so the obvious JavaScript round trip works.
_Caller impact:_ read-modify-write on a schedule was a `400 invalid_request`.

**3. `scheduleSpec` on a `PUT` is a SILENT NO-OP.**
`{ scheduleSpec, enabled: false }` answers **HTTP 200**, applies `enabled`, and leaves the cadence
exactly as it was. To change the cadence send `schedule: { kind: 'cron', expr, tz }` — the input
vocabulary. _Caller impact:_ a successful-looking update that quietly did not change the schedule.

**4. `ScheduleRun`'s fields were invented.**
`runs[]` is ONE array with TWO row shapes, discriminated by `source`: `run_projection` rows carry
`fired_at` / `status` / `consecutive_errors` (the outcome), `temporal` rows carry `scheduled_at` /
`taken_at` / `workflow_id` / `temporal_run_id` (the dispatch). Rows are grouped by source, not sorted
by time. **Neither shape carries `session_id`** — there is no walk from a fire to the session it
created; match `channel: 'cron'` and the `session_key` prefix instead.
_Caller impact:_ `run.status` was `undefined` on half the rows and `runs[0]` was not the latest fire.

**5. `EnvironmentRecord.state` and `.ownership` do not exist.**
Lifecycle is `status` (`active` / `archived`) and the tenant is flat: `scope` + `org_id`. The record
also gained `latest_ready_version`, and the two version numbers are not the same number:
`latest_version` is `1` the instant you create an Environment while version 1 is still `queued`;
`latest_ready_version` is `null` until a build lands. **Pin `latest_ready_version`.**
_Caller impact:_ `env.state` and `env.ownership.org_id` were `undefined`, and pinning
`latest_version` on an agent answered `409 environment_not_ready`.

**6. `EnvironmentVersionRecord.state` does not exist — the field is `status`.**
The JSDoc told callers to poll `getEnvironmentVersion` until `state === 'ready'`. `state` is
permanently `undefined`, so that loop compares `undefined` to `'ready'` for as long as the process
lives. _Caller impact:_ **an infinite loop** — the same class of bug as the `actual_state` trap this
SDK was written to prevent. Also note `e2b_build_id` is populated while a version is still
`building`, so it is not a readiness signal either. `status === 'ready'` is.

**7. `SessionRecord` had no `run_status`, and `status` is not the outcome.**
`listSessions` rows carry `run_status` (`succeeded`, `running`, …) and have **no `status` key at
all**; `getSession` returns `status: null` for the very same session, alongside its own `run_status`.
`status` is now typed `string | null`. _Caller impact:_ **this is the one correction that affects
published 0.0.3 consumers** — `session.status` was typed `string | undefined`, and reading it got
`null` from a read and `undefined` from a list row, never an outcome.

**8. `SkillRecord.ownership` required both fields as strings.**
An `org`-scope skill answers `owner_uid: null` (it belongs to the org, not a person), and a `global`
catalog row answers **both** fields as `null`. `SkillRecord.ownership` is now deliberately looser
than `Ownership`. In the same response, `latest_version` comes back as the **string `"1"`** from the
multipart create while other surfaces spell it as a number — compare loosely, or `Number()` it.
_Caller impact:_ `ownership.owner_uid` was typed non-null and was `null`, and `latest_version === 1`
was `false`.

### Platform behaviour you have to know

These are not SDK bugs and cannot be typed away. They are how the platform behaves.

- **`scheduleSpec` on a `PUT` is accepted, answers 200, and is ignored** (see 3). The response of a
  no-op update is byte-identical to the response of a real one; only a follow-up `getSchedule` can
  tell you which you got.
- **`triggerSchedule` on a DISABLED schedule answers `triggered: true`** while the run projection
  records `status: "skipped"`. `triggered` means the fire was dispatched, never that the turn ran.
  The outcome is only in `listScheduleRuns`, on the `run_projection` row.

### Added

- **Schedules** — `listSchedules`, `createSchedule`, `getSchedule`, `updateSchedule`,
  `deleteSchedule`, `triggerSchedule`, `listScheduleRuns`. Schedules outlive their agent: delete them
  yourself before deleting the agent.
- **Environments** — `listEnvironments`, `getEnvironment`, `createEnvironment`,
  `createEnvironmentVersion`, `getEnvironmentVersion`, `archiveEnvironment`. `archiveEnvironment`
  percent-encodes the colon in `{id}:archive`; a raw `:` is a 404, which is the whole reason the
  method exists.
- **Skill registry** — `uploadSkill`, `uploadSkillVersion`, `listSkills`, `deleteSkill`. The zip's
  single top-level directory name must equal the `name` in `SKILL.md`'s frontmatter; `scope` may only
  be `org` or `personal`.
- **Sessions** — `listSessions`, `archiveSession`, `deleteSession`, and `listAllEvents`, which pages
  `listEvents` to the end. `listEvents` truncates at 500 with nothing in the response to say so.
- **Readiness** — `waitUntilRunning`, which polls `status.desired_state` and never `actual_state`.
  `actual_state` is chat-channel health; an API-only agent parks at `activating` forever.
- **Approvals** — `listApprovals`, `resolveApproval`. The route answers, but no real pending approval
  has ever been produced, so `ApprovalRecord`'s field names are unverified. Read defensively.
- **Automation and operations** — `wake`, `exec`. A non-zero `exec` exit is still HTTP 200: the
  promise resolves, check `exit_code`.
- **MCP** — `McpServerDeclaration` on `AgentResource.mcp`. Unauthenticated remote servers only;
  `credential` is accepted and stored but unusable through the gateway.

### Fixed

- **`ZooclawError.type` was `undefined` for every agent-family error.** There are two error
  envelopes: most families answer `{ error: { type, message } }`, the agents family answers
  `{ code, detail }`. Only the first was parsed, so an agent `404` reached callers as
  `type: undefined` with the message `HTTP 404`. Both are parsed now, and the codes are surfaced
  verbatim — note the vocabularies differ (`not_found` vs `service_api.not_found`).
- `createEnvironment`'s doc comment told callers to poll for `state: 'ready'`. See correction 6.

### Tests

`pnpm test` is now the whole gate, and it runs the type checker before the suite — about half of what
this SDK guarantees is type-level, and reintroducing a wrong response type fails `tsc` rather than an
assertion.

- `src/__fixtures__/` — 55 REAL recorded staging responses, scrubbed of ids and credentials but
  otherwise byte-faithful, down to `latest_version: "1"` being a string. Never hand-authored: a
  hand-written fixture encodes the same guess the type does, so it can only agree with a wrong type.
- `src/responses.test.ts` — every fixture replayed through the method that returns it. Asserts
  declared fields, absent fields, `null` versus missing, and — for each record type — that the SDK
  declares nothing no recorded response has ever carried. All eight corrections above are red under
  that check if reintroduced.
- Tests now import through `src/index.ts`, the published entry point, and `src/index.test.ts` pins
  the export set, so a symbol missing from the entry point is a failing test rather than a broken
  consumer.
- `src/sse.test.ts` — the frame parser split into its own file.
- CI on push and pull request: Node 24, `pnpm install --frozen-lockfile`, `pnpm test`, `pnpm build`.
  The staging probes in `examples/` are excluded from the test glob and never run in CI — they need a
  real API key and mutate a live tenant.

## 0.0.3 — 2026-08-05

Initial public release: agents, sessions, durable events and the SSE stream.
