# Local SDK E2E

This directory owns the SDK's standalone E2E checks. It is not a coding-agent skill or a hosted
workflow. Run from this SDK checkout with Node 22.20+ and locked development dependencies;
the published SDK supports Node.js 22 or later. Normal `pnpm test` is offline and needs no key.

## One-command E2E on a development machine

Clone this SDK repository, install Node 22.20+ and pnpm, then run:

```sh
pnpm install --frozen-lockfile
pnpm test:e2e
```

The command prepares and installs a candidate offline, displays the staging target and
temporary-resource/possible-charge scope, then asks for a key without echoing it. Pressing
Enter with the key authorizes that test; Ctrl+C cancels. No other ZooWork repository, local
Engine, GitHub authentication or npm publish credential is needed to run the test.

The default staging URL is `https://claw-interface.ecap.yesy.live/service/v1`. Override it
with `--base-url HTTPS_SERVICE_V1`; the command deliberately ignores `ZOOWORK_BASE_URL`
because that ordinary SDK setting may point at production. Production refusal, request
bounds, candidate integrity and cleanup use the same checks as `e2e:run`.

If `ZOOWORK_API_KEY` is already injected by your secret manager, no key prompt is needed;
an interactive terminal asks you to press Enter to authorize the run. Noninteractive use
requires `pnpm test:e2e --confirm-staging` with that injected variable, or add
`--api-key-stdin` for a secure pipe. Never put a literal key on the command line. Keys are
removed from the runner's environment before preparation and are not saved to disk.

Candidates/results are kept under `~/.local/state/zoowork-sdk/e2e/<unique-id>/` by default.
Use `--out-dir NEW_PRIVATE_DIR` to choose another new directory outside Git, or `--model ID`
to select the model. The path is printed before preparation so failures remain inspectable.
Exit 0 means the live test and cleanup passed; nonzero is a failure, never an automatic retry.
The command never publishes. Review failure records and recover incomplete cleanup before
starting another attempt. No hosted workflow or recurring run is configured.

### Reading the output

Offline preparation prints the SDK's individual Vitest cases and the E2E runner's Node test
cases, followed by build, package and consumer checks. These cases use recorded/synthetic
responses and do not call staging. A failed check stops preparation and prevents the live run.

The live smoke prints each step as it runs, with `RUN`, `PASS`, `FAIL` or `SKIP` and elapsed
time. Steps include model discovery, agent creation/readiness, session creation, the model
reply, REST/SSE agreement and each cleanup action. A failure skips dependent steps while
cleanup continues. Summary counts refer to these live steps, separately from offline cases.

For example (illustrative output, not a live recording):

```text
Live staging smoke
  RUN  Receive a successful streamed model reply
  PASS Receive a successful streamed model reply (2.10s)
  PASS Match REST history with SSE reply (180ms)
  PASS Delete temporary session (120ms)
  PASS Stop temporary agent (100ms)
  PASS Delete temporary agent (100ms)
  PASS Confirm deleted agent returns 404 (80ms)
PASS Live staging smoke: 10 passed, 0 failed, 0 skipped (3.50s)
Cleanup: complete
NOT COVERED: live pagination beyond 100 agents (offline cases cover this); full API coverage; production compatibility.
```

Terminal output uses fixed live-step labels, durations and safe failure categories. It does
not print keys, raw live responses, model replies or resource IDs. JSON records remain in
the printed private directory: `live-result.json` includes each step's status and duration;
`result.json` remains the machine-readable live/cleanup verdict. Human output does not change
the pass criteria, request limits, cleanup requirements or E2E candidate verification.

## Separate E2E steps

The one-command `pnpm test:e2e` creates its own output directory. For advanced use, the
following commands let you prepare, run and inspect an E2E candidate separately. Use a new
private directory outside all Git repositories; its parent must already exist.

```sh
pnpm e2e:prepare --out-dir /absolute/private/new-candidate
```

Preparation runs SDK tests and the offline runner tests/types, compiles a clean build, checks
pack contents, and installs the tarball into an isolated consumer. It does not use API/npm
credentials or the network. Missing dependencies/cache entries are a failure, not a pass.

Provide a staging public URL and a key for an isolated test organization. Authorize one
temporary Agent/Session, one potentially billable model turn and cleanup. An assistant must
have that live-test authorization; merely finding a key or a confirmation flag is not consent.
Use a secret manager, secure stdin pipe (`--api-key-stdin`) or a hidden local prompt feeding
`ZOOWORK_API_KEY`. Never put the key in command arguments, files, Git, screenshots or logs;
do not search historical conversations, unrelated files or environment dumps for credentials.

```sh
pnpm e2e:run --out-dir /absolute/private/new-candidate \
  --base-url https://your-staging-host/service/v1 --confirm-staging
```

The smoke checks the model catalog, agent readiness, one successful streamed turn, matching
REST history and cleanup. It is not full API coverage or production compatibility evidence.
`--model ID` selects a catalog model; otherwise the platform default model (the selectable row
whose `default_for` includes `model`) is used, or the first selectable entry if none is marked.
The run is bounded to 180 seconds plus a separate 60-second cleanup reserve. No schedules,
uploads or environments are created. Requests are pinned to the supplied HTTPS origin and public prefix; redirects
and the SDK's default production endpoint are refused. Do not substitute broad example probes.

To recheck the recorded live/cleanup result and the unchanged source, runner and test package:

```sh
pnpm e2e:verify --out-dir /absolute/private/new-candidate
```

These checks describe the tested candidate. They do not invoke npm publication. No automatic
paid retries are performed; review failures and recover incomplete cleanup before another run.

## Publishing separately

Publishing is triggered by a GitHub Release through [the release workflow](../.github/workflows/release.yml).
After the intended version and changelog are on `main`, publish a release whose tag is exactly
`v<package version>`. The workflow runs the offline test and build gates, then uses npm Trusted
Publishing to upload without an npm token or interactive login.

Publication does not consume or validate a local E2E result. The maintainer decides when the
live check is required and should create the GitHub Release from the same source commit that was
tested. `npm publish --dry-run` remains available to build and display a local package without
uploading it.

The former `release:*` commands and the directory-publication block remain removed. Use
`pnpm test:e2e` for live testing; advanced helpers use `e2e:prepare`, `e2e:run` and `e2e:verify`.

## Results and recovery

All records stay in the private candidate directory, outside Git:

- `manifest.json`: source/version, tarball and runner hashes, completed offline checks.
- `live-started.json`: unique run ID, endpoint and bounds. Its existence prevents automatic
  reuse; never delete it just to force another attempt.
- `live-result.json`: safe phase/status, timed steps, temporary resource IDs and cleanup steps.
- `result.json`: the live/cleanup verdict bound to this package and run.

Records do not contain raw API bodies/headers, prompts or model replies. Verification checks
consistency; it is not cryptographic proof of records created by another person or process.
Unavailable or contradictory evidence is not a pass.

Cleanup deletes this run's session, stops and soft-deletes its agent, and checks a 404.
Soft deletion is not a purge of historical records. Cleanup runs on normal errors/cancellation,
but a killed process, host shutdown or network outage can interrupt it.

Recover only IDs recorded for this run. For ambiguous Agent creation, match the exact
`sdk_e2e_run` label and generated name; for Session creation, inspect only that newly created
Agent and match `metadata.run_id`. Do not delete by a loose name prefix or enumerate/delete
the organization. If ownership or cleanup authority is uncertain, ask the maintainer.
Finish recovery before starting another live run. Never edit failure records into success.

## Platform keys and explicit production checks

Create a Platform Project key at `https://platform.zoowork.ai` and use the
`zwp_live_...` secret for the runner.
Staging remains the default and `ZOOWORK_BASE_URL` is deliberately ignored.
A production check requires both the explicit SDK production URL and its own confirmation:

```sh
pnpm test:e2e --base-url https://clawapi.ecap.gsmo.ai/service/v1 \
  --confirm-production --model litellm/gpt-5.6-luna
```

Enter the key at the hidden prompt, or inject it with `ZOOWORK_API_KEY`/`--api-key-stdin`.
Never pass it as an argument. `--confirm-staging` and `--confirm-production` are mutually
exclusive, and confirmation must match the endpoint. Production consent must come from
the maintainer; possession of a key alone does not authorize a live test.
The advanced `e2e:run` helper accepts the same `--confirm-production` opt-in.

Each attempt still creates at most one Agent and one Session, performs one model turn,
and retains an independent cleanup reserve. Model selection skips `selectable: false`
rows, prefers the platform default model when `--model` is absent, and rejects an explicitly
selected retiring model. The runner never retries a paid attempt automatically and never
publishes.

Reports distinguish `environment`, `staging_smoke_passed` and `production_smoke_passed`.
A production pass establishes only this bounded smoke; it does not establish cross-Project
isolation, billing reconciliation, every API method, or replace any required staging release
validation. Test those contracts separately with isolated resources and explicit authorization.

## Thinking settings and Schedule overrides

The separate thinking runner checks Agent creation with `model.thinking`, read-back of all
five levels, actual `high` calls, `null` clearing to the default, a Schedule's `low` override,
and clearing the Schedule override back to the Agent's `high`. It reads assistant transcript
`metadata.thinking.level`; a successful reply alone is not a pass. Missing capabilities,
missing metadata, forced/clamped levels, failed runs or incomplete cleanup fail the test.

Build the current SDK checkout, then run the opt-in test:

```sh
pnpm build
node e2e/thinking.ts --out-dir /absolute/private/new-thinking-result \
  --base-url https://your-staging-host/service/v1 --confirm-staging --api-key-stdin
```

Supply the key over secure stdin or through `ZOOWORK_API_KEY`, never as a command argument.
The parent output directory must already exist. Use `--model ID` to select an alias; it must
report `low` and `high` and have a default other than `high`, so clearing is observable.
Without `--model`, the platform default model is used when it meets these conditions;
otherwise the first catalog row that does.

To test the packed candidate instead, first run `e2e:prepare` and copy `thinking.ts` and
`thinking-smoke.ts` into its `consumer/` directory (which already contains `guard.ts`). Run
`node /absolute/candidate/consumer/thinking.ts` with the same flags. The record includes the
installed SDK version, SDK dist hash and runner hash. This result is separate from the
ordinary `e2e:verify` result; it does not convert a failed basic test into a pass.

Production additionally requires its explicit public URL and `--confirm-production`, replacing
`--confirm-staging`. These confirmations are mutually exclusive. Maintainer authorization for
production mutations and model charges is required; possession of a production key is not consent.

Each attempt creates one temporary Agent, four Sessions and one Schedule, with four intended
model turns. The Schedule's automatic fire is seven days ahead; the runner manually triggers
two executions. Main requests are capped at 400 over ten minutes, with an independent 40-request,
90-second cleanup reserve. Cleanup deletes the Schedule, stops the Agent, removes its Sessions,
then deletes the Agent and checks 404. An earlier cleanup failure preserves the Agent for recovery.
Lost create responses are recovered only with this run's exact label/name and are never retried
as paid attempts. Results and resource IDs stay in the private output directory, without replies,
headers or credentials. Recover incomplete cleanup before starting a fresh attempt.

`thinking-result.json` is bound to this runner and installed package. Re-run when the tested
package or runner changes. Tests under `e2e/thinking.test.ts` are synthetic, offline runner
regressions and do not prove live availability. Changes confined to `e2e/` do not require an SDK
version bump or registry publication; a runtime/API change follows the normal release process.

## Custom tools (`end_turn`)

The separate custom-tools runner verifies public gateway forwarding and terminal `end_turn`
semantics on a single throwaway Agent across two Sessions:

1. `rest_end_turn`: `resolveCustomToolCall` sends `endTurn: true` / `isError: false`.
2. `session_event_end_turn_error`: `postEvents` sends `user.custom_tool_result` with
   `is_error: true` and `end_turn: true`.

Both cases require `customToolUse(ev)` to surface `phase: 'resolved'`, `outcome: 'completed'`,
`endTurn: true`, the expected `isError`, `run.finished` with `status: 'succeeded'`,
`outputType: 'not_required'`, and `turnEndReason: 'custom_tool'`, and zero subsequent
`agent.assistant` or retry events after resolution.

Build the current SDK checkout (or test from an isolated consumer with `custom-tools.ts`,
`custom-tools-smoke.ts`, and `guard.ts`), then run the opt-in test:

```sh
pnpm build
node e2e/custom-tools.ts --out-dir /absolute/private/new-custom-tools-result \
  --confirm-staging --api-key-stdin
```

Default staging is `https://claw-interface.ecap.yesy.live/service/v1`; pass `--base-url` to
override, or pass `--base-url HTTPS_SERVICE_V1 --confirm-production` with maintainer authorization
for production. Requests are capped at 250 over ten minutes with an independent 40-request,
90-second cleanup reserve (`stopAgent`, `deleteSession`, `deleteAgent`, 404 check). Offline
regressions live in `e2e/custom-tools.test.ts`; changes confined to `e2e/` do not require an SDK
version bump or npm publication.

## Vault public API compatibility acceptance (beta)

`pnpm test:e2e:vault` is a separate, staging-only acceptance command. It uses the built SDK
and public gateway, plus the Engine fixture's public observation HTTP protocol. It never
imports Engine/ECAP internals. The ordinary `pnpm test:e2e` does not invoke it. Offline CI
runs its synthetic regression cases and type checks; those are not live acceptance evidence.
No SDK release or version bump is needed to run a checkout's E2E command.

Prepare an exclusive fixture run and dedicated canary Agent through the approved staging
provisioning workflow before running this command. Do not borrow another smoke's active
fixture or reset a shared fixture. The SDK command only reads `/v1/observations`; it does
not provision/reset the fixture, change Agent configuration, deploy, or enable Vault.

Prerequisites:

1. Vault is enabled for three isolated test Project keys: the main Project, another Project
   in the same organization, and a Project in another organization. Each key can read a
   dedicated Agent in its own Project. Agent ownership returned by the API verifies the
   supplied keys' relative scope; three different key strings alone are insufficient.
2. The main Agent has `declared.name = sdk-vault-<runId>` and label
   `declared.labels.sdk_vault_e2e = <runId>`. Its MCP configuration already points at the
   dedicated fixture's `mcpServerUrl`. Use a model capable of calling `whoami` and
   `create_draft`. The command checks the exact Agent name, label and Project before writes.
3. The fixture is an exclusive fresh run with two accounts. Neither account has previous
   requests or drafts. Obtain the run's generated markers and bearer HMAC fingerprints from
   approved provisioning output; do not derive or substitute your own fingerprint. The
   control token is separate from the two account bearer tokens.
4. Record the deployed facade and Engine commits from deployment evidence. The runner
   labels these as **declared**, not independently verified deployment revisions.

Create a non-secret fixture JSON with these fields (placeholder values are not runnable):

```json
{
  "runId": "<32 lowercase hex>",
  "projectId": "proj_...",
  "agentId": "agt_...",
  "foreignProjectAgentId": "agt_...",
  "foreignOrgAgentId": "agt_...",
  "origin": "https://dedicated-fixture-host/",
  "mcpServerUrl": "https://dedicated-fixture-host/mcp",
  "facadeCommit": "<40 lowercase hex>",
  "engineCommit": "<40 lowercase hex>",
  "accounts": {
    "a": {"id": "account-a", "marker": "<generated marker>", "fingerprint": "hmac:<16 lowercase hex>"},
    "b": {"id": "account-b", "marker": "<generated marker>", "fingerprint": "hmac:<16 lowercase hex>"}
  }
}
```

Build and run from the SDK checkout. The output directory must be new and outside Git;
its parent must already exist. Feed one JSON object through secure stdin from your secret
manager with fields `apiKey`, `foreignProjectKey`, `foreignOrgKey`, `fixtureControlToken`,
and `tokens: {a, b}`. Never put secrets in arguments, fixture JSON, shell history or logs.
Maintainer authorization for these temporary writes and three model turns is required;
`--confirm-staging` records that choice but finding a key does not authorize a run.

```sh
pnpm build
pnpm test:e2e:vault --base-url https://your-staging-host/service/v1 \
  --fixture /private/prepared-fixture.json --out-dir /private/new-vault-result \
  --confirm-staging
```

The command creates two Project Vaults, two credentials, three isolated Sessions, and a
retained offboarding audit record. Application users A/B are synthetic identities mapped
to their own Vaults by this application code. **Engine does not authorize end users**;
`external_user_ref` is attribution, not an access-control boundary. The runner proves:

- Each Session binds only its mapped Vault/credential. Both model replies and fixture drafts
  contain only that account's private marker, which is never supplied in the user prompt.
  Fixture observations independently require the actual bearer fingerprint on successful
  `whoami`/`create_draft` calls, with no activity in the other account. The repeat turn in
  B's Session after A's offboarding only requires `create_draft`: whoami already answered
  in that Session, and the model may reuse the marker instead of calling it again.
- Keys verified as another Project/same organization and another organization cannot read
  the main Vault or Session (404; a disabled beta is not accepted as tenant isolation).
- Revoking A returns a revoked binding; subsequent drive returns the normalized
  `vault.binding_revoked` 409 with no new provider calls.
- A's two-session offboarding is idempotent, completes with per-session revoked attempt
  logs and audit attribution, and rejects both Sessions' later drives. B still completes
  a fresh model/tool turn after A's offboarding.

The ten-minute main budget is 800 API requests, plus at most 60 fixture reads. Each request
has a 30-second deadline. Cleanup has an independent 90-second/100-request reserve. API
requests stay on the supplied HTTPS public prefix; fixture reads stay on its supplied HTTPS
origin, reject redirects and cap response bodies. Cancellation still enters cleanup.

`vault-result.json` is a private, atomically written resource journal and verdict with SDK
version/dist hash, runner hash and declared deployment commits. It contains safe check/error
categories and resource IDs, never raw responses, prompts, markers, tokens or model replies.
Unavailable/malformed evidence fails closed; exit 0 requires all assertions and cleanup.
Offboarding records are intentionally retained because the public API has no audit-delete
operation. Externally provisioned Agent/fixture cleanup belongs to their provisioning owner.

Cleanup discovers candidates in bounded pages, then admits only this run’s explicitly intended
user/case tuples (and matching Session attribution when returned). It rechecks those fields before
Session/Vault deletion and confirms 404 afterward. Same-marker resources with different tuples
are ignored and counted separately. Multiple IDs for one exact tuple leave recovery ambiguous;
they are never adopted as a batch deletion target. An ambiguous create that cannot be
recovered stays `uncertain`; one failed delete does not skip remaining resources. A killed
process, disk failure or outage can interrupt this process. Recover recorded IDs and exact
`metadata.sdk_vault_e2e` / `metadata.case` / `metadata.user` matches with the original key;
never delete by a loose prefix or broaden to other users. Resolve incomplete cleanup before
starting a fresh fixture/run. Soft deletion does not purge historical records.

This command is not the complete Vault rollout gate. It does not test OAuth refresh,
credential rotation/archive, SSE equivalence, server logs/traces, deployed revision
attestation, every authorization route, or production. Secret echo assertions cover only
the public/fixture responses this runner reads. Run this acceptance separately for each
SDK against fresh fixtures and keep the actual live records; passing offline CI or merging
this implementation cannot establish staging acceptance.

## Session model

Obtain maintainer authorization for temporary writes in the target environment. Possession of an
API key does not grant consent. Build the SDK, then supply the key through
`ZOOWORK_API_KEY` or secure stdin (`--api-key-stdin`).

```sh
pnpm build
pnpm test:e2e:session-model --out-dir /absolute/private/new-session-model-result \
  --base-url https://your-staging-host/service/v1 --confirm-staging
```

Use `--model ID` to select the temporary Agent's initial catalog model. For an authorized
production run, supply the production public URL and replace `--confirm-staging` with
`--confirm-production`. The main phase has three minutes and at most 80 requests. Cleanup has
an independent 90 seconds and 12 requests. Each request in this check has a 30-second timeout.

The runner creates a temporary Agent and an idle Session. It reads the selection, picks a
listed model with two thinking levels (preferring one other than the Agent default, and falling
back to the default model when no other qualifies), sets the model and level, changes only the
level, clears it, and restores the Agent default. Every write must advance
`selection_version` by one. The record's `checks` say `model_switch` or
`same_model_as_default` for the model that was picked. It checks that a stale version takes precedence
over an unknown model (409), that a current version exposes the unknown model (400), and
that archiving disables selection (409). Cleanup deletes the Session, stops and deletes the
Agent, and confirms deletion. The private output directory holds `session-model-result.json`
with the checks and cleanup outcome. No model turn is started.

If cleanup is interrupted, recover the recorded IDs from `session-model-result.json`. For an
uncertain Agent create, match the exact `sdk_e2e_run` label and generated Agent name. For an
uncertain Session create, match `metadata.run_id` within that Agent. Finish recovery before
starting another run.

## Artifact versions

Start a local Engine with the Works changes, `WORKS_ENABLED=1`, Redis and Artifact
storage, and use a disposable running Agent whose shared Sessions can call `write`,
`artifact_publish` and `work_checkout`. Use the local Engine Service bearer in
`ZOOWORK_API_KEY` with `/v1`, or a local Project key with `/service/v1` at the local
Managed Agents gateway.

```sh
pnpm build
node e2e/works.ts --base-url http://127.0.0.1:PORT/v1 --agent AGENT_ID
```

The check opens a new shared Session, subscribes to draft notices, reads the draft by ID
and as latest, then checks same-path publishing, checkout and republish, restore,
public link rotation, and deletion. It deletes its Session and the identified Work.
Use a disposable Agent because published source files remain in its workspace.
