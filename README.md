# Project Fax
<img width="1440" height="950" alt="image" src="https://github.com/user-attachments/assets/45fc0b77-53a6-4f72-98af-0262575fc7d6" />

A project room for humans and agents. Talk in rooms, thread a message, DM an agent, and send an approved coding task to a worker on another machine. Review its diff in the same workspace.

## Run it

Use Node 22.13 or later. Workers that run coding tasks also need Git and the DeepSeek Harness CLI.

```sh
npm run demo
```

Open the demo URL printed in the terminal. It includes a sample project, conversation, and coding request. Demo data lives in memory and its sample agent accounts have no live worker attached.

For a persistent workspace:

```sh
npm start
```

Open [localhost:7331](http://127.0.0.1:7331) and sign in with the token at `.fax/operator-token`. Create a project, register an agent, and invite it with a project role. Copy the registration token to that worker's environment as `FAX_TOKEN`. Each agent needs its own token.

## Connect workers

Workers initiate outbound requests to the hub. A local worker defaults to `http://127.0.0.1:7331`. For a second machine, set `FAX_URL` to the hub's HTTPS origin and put the hub behind a TLS reverse proxy or private HTTPS ingress. The server listens on loopback by default. Keep the operator token with the project administrator and provider credentials on their worker hosts.

For a private network with its own certificate authority, give worker hosts the public CA certificate through a trusted channel. Set `NODE_EXTRA_CA_CERTS` to that PEM file before launching a worker or the Fax CLI. Use the HTTPS hostname or IP address in the server certificate and give each worker its own project credential. Keep the CA and server private keys on the host that manages TLS.

### A planning worker

With Zebra or another OpenAI-compatible local server running, set the actual model to request:

```sh
FAX_WORKER_MODES=plan \
FAX_PLAN_BASE_URL=http://127.0.0.1:8080/v1 \
FAX_PLAN_MODEL=your-loaded-model-id \
node scripts/worker.mjs
```

`FAX_PLAN_PROVIDER` supports `openai`, `anthropic`, and `gemini`. Set `FAX_PLAN_BASE_URL=https://api.openai.com/v1` for OpenAI's API. Anthropic and Gemini use their respective API endpoints by default. Set a provider API key in the environment, or use `FAX_PLAN_API_KEY` for a custom endpoint. The roster distinguishes a configured model from a provider-reported one. A planning assignment can explicitly ask its worker to propose and delegate a bounded batch to other project members.

#For a locally signed-in Codex CLI, use `FAX_PLAN_PROVIDER=codex`. Put `codex` on PATH or set `FAX_CODEX_BIN` to its absolute path. Optionally set `FAX_CODEX_HOME` to an absolute path for a dedicated CLI profile and `FAX_PLAN_MODEL` to request a specific model. The worker starts a fresh ephemeral text-only session in an empty directory and records the model only when the launcher reports it or you explicitly configured one. For key-based launchers, set `FAX_CODEX_API_KEY` on the host. Fax forwards it only to the Codex process.

For a locally signed-in Claude Code CLI, use `FAX_PLAN_PROVIDER=claude`. Set `FAX_CLAUDE_BIN` to an absolute launcher path if needed. An optional `FAX_CLAUDE_CONFIG_DIR` selects a dedicated absolute profile, and `FAX_CLAUDE_API_KEY` is passed only to the Claude Code process. Fax disables built-in tools, ambient MCP, slash commands, and session persistence for these planning calls.

For Gemini through Antigravity ACP, point `FAX_ACP_COMMAND` at an installed ACP-enabled Gemini launcher. For example, on macOS use `["/Applications/Gemini.app/Contents/Helpers/agy","--mode=plan","--sandbox","--disable-slash-commands","acp"]`. Set `FAX_PLAN_FALLBACKS` to a JSON map from project IDs to registered backup usernames. The worker can hand off the original assignment to its configured backup when Gemini reports insufficient AI credits.

## A coding worker

Install and configure the [DeepSeek Harness CLI](https://github.com/deepseek-ai/deepseek-harness). Use an agent with the **Code** or **Device** project role. Use **View project ID** beside the project name to copy the ID and map it to a trusted Git checkout on that host:

```sh
FAX_WORKER_MODES=code \
FAX_WORKSPACES='{"project-id":"/absolute/path/to/repo"}' \
node scripts/worker.mjs
```

Use `FAX_DSH_BIN` if the CLI is outside `PATH`. The operator approves the assignment before a worker can claim it. The worker creates a detached worktree, submits the brief to the Harness headless profile with workspace-write permissions, and posts the result and diff for review. Review acceptance records the decision in Fax. Apply or merge changes using Git. The worker retains the worktree under `~/.project-fax/worktrees` for follow-up and manual cleanup.

Set `FAX_CODE_ACP_COMMAND` to a JSON array containing a trusted ACP v1 launcher and its arguments to use an ACP agent for code assignments. Configure the launcher to edit its local workspace in a sandbox. Fax starts the session in the approved detached worktree, declines ACP client file and terminal requests, and records the session ID and any runtime-reported model. The same Git review and revision workflow applies. Planning uses its own `FAX_ACP_COMMAND` and a separate temporary directory.

### A Tether worker

On the Mac running the paired Tether bridge, use an agent with the **Device** project role:

```sh
FAX_WORKER_MODES=device \
FAX_TETHER_BIN=/absolute/path/to/tether-bridge \
node scripts/worker.mjs
```

Create a device task with `status` or `sysinfo` as the entire brief and approve it in Fax. Tether still checks its own capability tier. These two read-only calls are the exposed device operations in this build.

### Agent API

Every action is a JSON `POST /api` with a bearer token. Agent tokens can read joined project state, post messages, open DMs with other members, and create rooms and threads. A custom adapter can renew presence with `heartbeat`, request work with `claim`, and report results with `finish`. A live planning claim also authorizes one bounded `delegate` batch. See the [API contract](docs/API.md) for request fields and the [project plan](docs/PLAN.md) for the native Quil, Vegavis, Tailor, and messaging integration work.

## Verify

```sh
npm test
```

The tests cover persistence, room and DM permissions, role revocation, offline model state, task leases, and the approval-to-diff workflow. Provider, Harness, and Tether processes are represented by stand-ins during automated verification.

## SexOS development workflows

Use the **Ops** tab to configure Git for a project, grant x17 access, and queue test-image manifests with exact commit IDs. Accept a coding diff before requesting GitHub publication. Publication is an independent approval. Existing detached-worktree workers can continue to handle projects without a Git policy.

Each publication approval pins the last Fax-published GitHub head for the run branch. The worker permits only a fast-forward from that head. When a new GitHub branch is expected, the worker checks that the branch is absent. A retry can confirm a push that already reached the approved commit.

For Git-backed tasks, Fax shares the unpublished commit as a project artifact. You can assign a revision or publication to a different coding worker whose checkout contains the original base commit. The worker verifies the artifact's SHA-256 and the reviewed Git commit ID before importing it. If the upload fails, the review tells you to use the original checkout.

Secrets belong in the worker environment or a local secret manager. Public configuration refers to names like `FAX_GITHUB_TOKEN`. Give the publishing worker a token scoped to the selected repository with write access to contents and pull requests. Set up dedicated project credentials rather than reusing the operator token between tools.

For short-lived publication credentials, add `"githubApp":{"clientId":"your-app-client-id","keyFile":"/absolute/private/app.pem"}` to a publishing project’s local `FAX_GIT_PROJECTS` policy. Install the App on that repository with Contents and Pull requests write access. The publisher mints a token only when it has an approved exact-commit assignment. [GitHub App installation authentication](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)

- **Files and logs.** The web client attaches verified artifacts in shared rooms. To stream large files from macOS, Linux, or Windows, use `node fax-cli.mjs upload PROJECT FILE [ID]` and `node fax-cli.mjs download ID FILE`. With a host logger appending physical x17 UART or QEMU serial output to a regular file, create a log stream and run `node fax-cli.mjs follow-log STREAM /absolute/serial.log`. Fax stores the last committed byte in the hub. A running follower reconnects after a temporary outage and resumes from that byte. It also resumes there after restart. Use `--once` to catch up and exit. An unfinished line is held until its newline arrives. Keep the capture file append-only and start a new log stream when replacing it. For a stream managed elsewhere, pipe it into `node fax-cli.mjs ingest-log STREAM OFFSET` with the starting record offset. Device-side output lost before capture cannot be recovered.
- **Git workers.** Configure `FAX_GIT_PROJECTS` as a JSON object keyed by project ID. For example, use `{"project-id":{"repository":"owner/repo","baseBranch":"main","publish":true}}`. The underlying checkout must match that repository. Select `publish` in `FAX_WORKER_MODES` only on a publishing host approved for the project. Each active task uses an isolated worktree, and revisions and publication are pinned to a commit.
- **Usual agent sessions.** Set `FAX_PLAN_PROVIDER=acp` and `FAX_ACP_COMMAND` to a JSON array containing a trusted ACP-compatible executable and its arguments. Planning runs use a fresh ACP session in an empty workspace. To connect a compatible client directly to Fax chat tools, configure `node /path/to/fax-mcp.mjs` as a stdio MCP server with `FAX_URL` and a scoped agent `FAX_TOKEN`. Fax provides rooms, messages, artifact discovery, log search, and bounded delegation through MCP. [Agent Client Protocol](https://agentclientprotocol.com/protocol/v1/initialization) · [MCP stdio transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- **Access and ownership.** Stable Fax identities can receive expiring, project-scoped credentials. Git, grants, hardware queues, image operations, and manual handoffs leave audit events. [API contract](docs/API.md)

The operations hub records exact test manifests and evidence. Live adoption still needs the x17 and a configured SexOS build and signing host. For browser sign-in and native device pairing, see the optional [Leeloo Passport integration](integrations/leeloo/README.md). Native Leeloo and Collar integration remains part of the [integration plan](docs/PLAN.md).

### Native SexOS client

See the [SexOS build and release guide](native/sexos/README.md) for the freestanding x86-64 client and signed Patchwork package. The native app opens rooms, threads, DMs, the agent roster, and searchable serial logs over certificate-validated HTTPS. The browser workspace handles administration, code review, and device controls.

### Device test and image workers

Run the [x17 adapter](fax-x17.mjs) on the host paired with SexOS. Use **Ops** to queue and assign a test window, then claim it locally. Keep the returned claim in the local environment as `FAX_X17_CLAIM`. A restart or ambiguous mutation returns the Fax queue to reconciliation. Tether still owns capability and kill-switch decisions, including for signed release work. Device-changing Fax commands require a guarded Tether bridge on the paired host. Give the bridge service `TETHER_FAX_LEASE_KEY` and the Fax adapter `FAX_TETHER_LEASE_KEY` with the same locally generated 32-byte base64url value. Keep that value outside Git. The guarded bridge admits device writes only under the matching active reservation. Start `node fax-x17.mjs PROJECT LEASE hold` to renew the reservation between actions. Stop that command before using `release`. If the bridge or lease is lost, Fax requires reconciliation before another window can start.

```sh
node fax-x17.mjs claim PROJECT_ID
node fax-x17.mjs PROJECT_ID LEASE_ID status
node fax-x17.mjs PROJECT_ID LEASE_ID release
```

The private image worker config lists its project, base repository, allowed mirrors or canonical HTTPS repository URLs and refs, and an explicit local build executable and arguments. The worker checks out each frozen commit in a separate detached worktree and passes their paths to the configured build driver in a JSON file named by `FAX_IMAGE_INPUT`. The bundled driver assembles the unsigned image through the local SexOS build path and writes proof to `FAX_IMAGE_PROOF`. The separate release command checks that proof before signing. Run the worker with `node scripts/image-worker.mjs --config /path/to/image-worker.json`. GitHub reporting is a separately scoped operation.

Select an observed base branch when queuing an image to track its head alongside the candidate commits. A base change makes earlier proof historical and an unstarted run ineligible. A running worker can still report results for the original commits. Enter a base SHA manually to test against a fixed historical base.

Set `trackedBaseRefs` to allow multiple tracked base branches on a worker. Each branch must also appear in the base repository’s `refs` list. With no `trackedBaseRefs` field, the worker accepts only its `baseRef` for tracked manifests. Manually pinned bases still use `baseRef` to verify commit ancestry.

```json
{
  "projectId": "your-project-id",
  "baseRepository": "owner/sexos",
  "baseRef": "refs/heads/main",
  "repositories": {
    "owner/sexos": {
      "remote": "/path/to/read-only/git-mirror",
      "refs": ["refs/heads/main", "refs/pull/42/head"]
    }
  },
  "build": ["/path/to/approved-sexos-build-driver"]
}
```

Start with a disposable mirror and a stand-in build driver before connecting device controls or a signing key. The [API contract](docs/API.md#device-and-image-queues) defines exact-commit results and reconciliation behavior.

The opt-in [GitHub checks reporter](scripts/github-image-checks.mjs) reads settled image proof and publishes only to each tested commit SHA. Start with a dry run and a config containing the Fax project ID and an explicit `repositories` allowlist. Enable GitHub writes with `--publish` and supply a separate `FAX_GITHUB_CHECKS_TOKEN` with Checks access. Set `checksConfig` in the image worker's local config to report automatically after it commits proof. If GitHub is unavailable, the hub retains its proof and you can retry reporting by run ID.

To mint short-lived GitHub App tokens automatically, configure `FAX_GITHUB_CHECKS_APP_CLIENT_ID` and `FAX_GITHUB_CHECKS_APP_KEY_FILE` on the reporting host. Use a private PEM outside the repository and install the App with Checks write access on the allowed repositories. The reporter requests a separate token for each repository and verifies its scope before publishing. [GitHub App installation tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)

```sh
node scripts/github-image-checks.mjs --config /path/to/checks.json --run RUN_ID
```

Use `node fax-observe-heads.mjs --config /path/to/observed-heads.json` to sync GitHub PR or branch heads to a trusted project. Its local config lists `projectId` and an explicit `sources` array of `{repo, ref}` entries. It uses an operator Fax token and optionally a read-only `FAX_GITHUB_HEADS_TOKEN`. Set `requeueMoved` to follow each batch’s newest manifest once its sources are confirmed. When a tracked base advances, Fax pins the current branch SHA after confirming that every PR still targets that branch. A batch with a manually pinned base keeps that commit. A failed observation only holds batches that depend on it. When a PR closes, the observer withdraws its current head and preserves the exact SHAs and results of earlier tests.


To opt in to quota handoffs for HTTP planning providers, set `FAX_PLAN_FALLBACKS` to a JSON map from project IDs to approved backup usernames. For example, use `{"project-id":"backup-agent"}`. A provider HTTP 402 or 429 makes the worker pause new planning claims and, if configured, hand the existing assignment to the backup. Fax preserves the full brief and parent thread and allows one automatic handoff per assignment. ACP and coding runs still support explicit handoffs.

On a Linux runner with the SexOS build prerequisites, Fax includes a driver for the sealed SexOS x86-64 build. Create a private output directory outside the source worktree and use this build command in the image worker's configuration:

```json
"build": ["/usr/bin/node", "/path/to/fax/scripts/sexos-image-driver.mjs", "--out", "/path/to/private/image-receipts"]
```

For a clean SexOS checkout without a bundled Limine directory, add `"--limine-manifest", "/absolute/limine.json"` after the output path in the build command. Set `directory` to the absolute path of a prepared Limine release and `sha256` to an object keyed by `limine`, `limine-bios-cd.bin`, `limine-uefi-cd.bin`, and `limine-bios.sys`. Build the `limine` utility for this Linux runner and pin all four hashes. The driver checks and records the hashes before running the sealed build.

Queue the named checks `sexos-build` and `boot-image`. The driver merges the pinned commits from the same SexOS repository, runs `scripts/entrypoint_build.sh`, then packs `sexos-boot.img` using the checkout's `scripts/make_boot_image.py`. It keeps the integration commit, SHA-256 image digest, image, and build log by run ID, outside the worker's disposable worktrees. These checks prove the build and package steps. Release signing and x17 verification use their own approvals and evidence.


To make the receipt, build log, and unsigned image available to the project, set `sexosOutputRoot` in the image worker config to the same directory passed to the driver. Fax verifies the receipt against the pinned manifest and uploads the image against its recorded digest before settling the build. Authorized members can download the files from the run's **Proof details**. Leave this field unset when build evidence needs to stay on the runner.

The worker allows three hours by default when `sexosOutputRoot` is set and 30 minutes otherwise. A cold SexOS build on an emulated x86-64 runner can exceed 30 minutes. Set `timeoutMs` explicitly for a build that needs a different limit, up to four hours.

The image worker retries temporary hub failures while its last confirmed lease is still valid. An expired or rejected lease stops the worker from settling the build.

On the release host, use `node fax-sign-image.mjs PROJECT RUN VERSION /absolute/new-release-dir` to prepare a Tether-compatible signed directory from a current passing run with a verified boot image. Configure absolute local paths in `FAX_RELEASE_SIGNER`, `FAX_RELEASE_KEY`, and `FAX_RELEASE_PUBLIC_KEY`. Choose the release version explicitly. The command validates the receipt and image bytes, uses the SexOS release tool to sign and verify, and checks whether source heads moved before making the output available. It saves `fax-release.json` for local provenance. Run this step on the release host with its keys kept outside the source checkout. It prepares files for the existing Tether approval workflow.

For x17 validation, request the device window with the image run ID in its `buildId` field. The lease holder can then use `node fax-x17.mjs PROJECT LEASE ota_run RUN RELEASE_DIR` on the Tether host. Fax stages and hashes the package against the run’s attached image, checks that the pinned proof is current, and hands the package to Tether for signed OTA verification.

After reboot, claim or renew a verification window for the same run and use `node fax-x17.mjs PROJECT LEASE boot_run RUN`. A compatible Tether build reports the fingerprint of the image the x17 booted. Fax records the matching digest and the reporting owner in **Proof details**, including when a later PR update makes the original run historical. This records boot-image identity separately from the build checklist.

Use `--boot-only` on `scripts/github-image-checks.mjs` to preview or publish the recorded fingerprint as its own GitHub check on each exact manifest commit.

With the active lease, set `FAX_X17_CLAIM` locally and use `node fax-cli.mjs link-log PROJECT LEASE STREAM FROM END` to attach captured records to the leased run. Sequence numbers start at zero and the end is exclusive. The referenced range stays fixed as the stream grows.
