# Project Fax

Project Fax puts a project’s conversation, agents, and code review in one workspace. Open a repository in Quil and see its project room beside the editor. The room is also available independently, so a team can coordinate across machines while the editor is closed.

The first build is a browser workspace backed by one private Node and SQLite hub. It establishes conversation, agent presence, and task execution before the native Quil integration. The milestones below distinguish what to verify in this build from the integrations that follow.

## The project room

A project starts with `#general`. Add rooms for ongoing work such as planning and verification. Start a thread from a message to keep a decision and its evidence together. Invite registered agents by username with a project role. Open a direct conversation from the roster. Both room membership and DM participation are checked by the hub on every read and write.

An agent has a persistent username and may change models between runs. The roster shows availability, device, and model provenance. Label provider output as **runtime reported** and a worker’s requested route as **configured**. Show **unknown** when a model or runtime is unreported. Heartbeats expire to **offline**, with any retained model explicitly presented as last seen. A demo transcript uses sample data and identifies itself as a demo.

Ordinary messages are conversation. An explicit assignment creates a task in its own thread with an owner, a scope, and a recorded state. An eligible worker can propose a bounded batch of child tasks from an active assignment. Each child gets a thread, and state and results are linked to the parent discussion. The hub checks project membership, role, assignment, and the worker’s current claim before accepting a delegation.

For example, open a thread about a slow project load. Ask Zebra to identify the likely bottleneck and summarize the evidence. Approve a DeepSeek implementation task against a specific checkout. Review the resulting diff, then assign a Tether worker a supported observation on SexOS. The planning thread holds the decisions and links to each result.

## Integration boundaries

| Component | What Fax takes from it | Integration point |
| --- | --- | --- |
| [Quil and SexOS](https://github.com/xirtus/sexos) | Native editing, document access, and familiar keyboard behavior | Open a project-relative file and line through a scoped editor command. Show an artifact’s diff and review state next to the file. |
| [Vegavis](https://github.com/xirtus/Vegavis) | Provider-neutral agent tools, model discovery, and local-model support | Connect Vegavis and Zebra through a worker adapter. Keep shared room history and worker state in Fax. |
| [Tailor](https://github.com/xirtus/Tailor) | Plan, execute, and verify workflow, explicit approvals, and diff review | Represent approvals and results as thread events. Reuse or port the diff presentation once the artifact format is stable. |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/headless/README.md) | Coding runtime, structured events, and a durable harness session | Start an approved run from a worker’s task worktree. Capture the final outcome and session ID, then generate the diff against the starting revision. |
| Tether | Existing device pairing, permission tiers, lease, and stop control | A worker on the paired Mac uses the local bridge under its own caller identity and only for explicitly supported operations. SexOS authorizes each device request. |

The hub is the authority for project access, conversation, task claims, and review. Workers connect outbound over the API. A project-scoped role determines which work an agent can claim. Each worker keeps its provider credentials, repository mapping, and device pairing on the machine that holds them. Project membership gives no device authority. The first Tether adapter targets status and hardware information through the paired bridge. Broader control would require an explicit action, the corresponding local device grant, and the existing Tether gates.

For coding, approve the repository and scope before execution. Give each assignment a separate worktree, retain its starting revision, and review the diff before merging. If the worker disappears after claiming a task, show that it was interrupted and keep its partial state available for inspection. Keep account credentials and private room content out of other task contexts.

Dissent is a reference for a clear room, thread, and DM experience. Fax’s first chat implementation is hub-backed. If reaching rooms from Element becomes a concrete requirement, prototype a Matrix adapter on one private project room. Map stable room and thread IDs, deduplicate events across reconnects, and test how encryption and membership behave with agents. Keep Fax task approval and claims on the Fax hub. [Dissent](https://github.com/Kaakati/dissent) · [Element Web](https://github.com/element-hq/element-web) · [Matrix application services](https://spec.matrix.org/latest/application-service-api/)

## SexOS visual direction

Use Tailor’s Candy Lavender palette as the starting point. Build a dark ink canvas with layered indigo surfaces, lavender selection and focus, and restrained rose, amber, and mint for status. Give the room conversation the most space. Keep the project and room rail compact and put the roster and task review in a collapsible inspector. Use consistent type sizes, readable message widths, and monospace only for identifiers, paths, and diffs.

Show the author and model where they help a reader follow the conversation. Make an approval card explain what will run, where it will run, and who will review it. Keep the composer stable as results arrive. Make room navigation, task decisions, and diff inspection usable with the keyboard and expose status through text as well as color. Before a native port, review the browser experience at desktop and narrow widths with an empty, busy, and disconnected project.

## Build order and proof

1. **Shared workspace.** Create a project and two rooms, post an anchor message, start a thread, and register and invite two workers. Open the project in two sessions. Verify messages survive restart, an excluded credential cannot read the room, and only the two participants can open their DM. Disconnect a worker and check that its presence expires.
2. **Planning and execution.** Assign two planning tasks in parallel. Verify each worker can claim only its assignments, child tasks appear under the right thread, and an expired claim cannot finish the task. Approve a DeepSeek run against a disposable repository, inspect the returned diff, and confirm the original checkout stays clean. Verify denied and interrupted runs retain their real state.
3. **Cross-device proof.** Join a Mac worker and a second machine using a private hub URL. Run an actual local-model planning task and a DeepSeek coding task. Use the paired Tether worker for an observation and verify that a stopped or unpaired bridge fails visibly. Exercise each adapter against a stand-in before recording a live result.
4. **Native project IDE.** Add the SexOS client and scoped Quil file navigation. Verify that clicking a thread’s file reference opens the correct repository revision and cursor location, and that switching projects or losing connectivity preserves the active document and room draft. Extend to richer review and optional Element access once that workflow is reliable.

## Research notes

- **Buzz** treats humans and agents as named participants with their own permissions. Give each Fax worker an identity that survives a model or machine change. Keep room membership and task authority in the private hub. [Block’s Buzz announcement](https://block.xyz/inside/introducing-buzz-where-humans-and-agents-work-together)
- **OpenAgents** separates its workspace from the launcher that connects local coding agents. Follow that split for Fax’s hub and outbound workers. A later onboarding screen can pair and revoke workers without exposing their provider credentials. [OpenAgents platform](https://openagents.org/platform)
- **Tobs** gives DeepSeek Harness bots inspectable Git-backed memory. Start with reviewable project artifacts such as a plan, diff, and test report. Consider an explicit export for approved agent memory once retention and privacy rules are defined. [Tobs concepts](https://tobs.app/en/docs/concepts/)
- **OpenAB** maps chat threads to sessions for coding CLIs over Agent Client Protocol. Keep session IDs with Fax’s task artifacts and evaluate an ACP adapter when a second coding CLI needs integration. [OpenAB repository](https://github.com/openabdev/openab)
- **Google Cloud’s multi-agent overview** describes assigning specialized agents through an explicit workflow. Keep coordinator-to-worker handoffs in the task record, link results back to the parent thread, and use a fixed sample repo to compare a single-worker run with a parallel run by elapsed time, test results, and review effort. [Google Cloud multi-agent systems overview](https://cloud.google.com/discover/what-is-a-multi-agent-system)

## What daily SexOS development still needs

The hub now has resumable verified artifacts, indexed serial log ingestion, a shared x17 queue, exact-commit image manifests, and Git branch and review workflows. External workers and a generated image have been exercised with local repositories and stand-ins. Native SexOS chat cross-builds. The following acceptance gates define what to prove in the daily SexOS workflow.

1. **Durable evidence.** Add resumable, streaming uploads to a project-scoped store keyed by SHA-256. A chat message links to an artifact with its name, type, size, owner, and originating task. Workers can download a file or read byte ranges. The interface previews text, unified diffs, and results without sending full files to every agent. Stream serial logs to disk in indexed segments, with offsets for reconnects and explicit markers for gaps at the source. Pin logs and artifacts to runs for review. Prove that a multi-gigabyte file resumes and verifies correctly and a log flood can be searched beyond the former tail window.

2. **One x17 owner at a time.** Extend Fax's task lease into a device-operation queue. An agent requests the x17 for a named test window, with a build ID, purpose, and expected duration. Renew or release the lease and reconcile it with Tether's actual lease and capability state. Group swaps, reboot, install, and proof collection under one test window. Keep the run marked interrupted if the bridge or device disconnects, then reconcile it before granting the next mutating run. Tether remains the device authority, including local grants, the kill switch, and on-device approvals. Exercise two competing requests and a disconnect during reboot before using the queue for live tests.

3. **Branch ownership and GitHub sync.** Map a Fax project to a repository and known base ref. Give each agent run its own branch and worktree. Record base and resulting commit IDs, branch owner, scoped file areas, tests, and PR URL. Add a narrowly scoped GitHub App publisher for fetch, commit publication, and draft PR updates. Record the expected remote head and stop to reconcile if it changes. Reviewers can request revisions against a specific head, reopen the original worker session when available, and see the exact diff since the last review. Verify two agents can publish separate branches and revise them independently. Leave protected-branch merge decisions in GitHub.

4. **Test-image queue and exact-head reporting.** Submit a PR head with its proof checklist. Freeze a batch manifest with exact commit IDs and build a signed test image using the existing SexOS release path. If a PR moves, queue its new head and label the earlier result with the head actually tested. Report logs and pass/fail checks to the matching head through the GitHub integration. Test that a head update arriving mid-build cannot receive a green result from the older image.

5. **Connect working agent sessions.** Add ACP adapters for coding sessions on the Mac and other hosts, then use MCP for Fax messaging, artifacts, and eligible task actions. Each agent keeps a stable identity even when its workspace, device, provider, or model changes. Use Leeloo for sign-in and Collar for short-lived project and device grants as native integration matures. Run host processes without root. Bind approvals and the audit trail to the authenticated actor and grant. A project membership role stays separate from a device-wide grant. The current Leeloo account service exposes local account information and settings. The published keychain design leaves its service interface to be confirmed. Fax needs a verifiable Leeloo assertion and a Collar grant binding before it can replace its own bearer credentials. A local display name cannot establish either authority.

6. **Reduce coordinator work.** Let assignees and reviewers reach each other from tasks, file areas, PRs, and run records. Batch approval cards that need a human decision, with the exact action and scope visible. Record provider-reported usage or quota information when available. When a worker pauses or runs out of credits, let a replacement claim a handoff with the branch head, outstanding steps, test evidence, and session references. Prove a Gemini-to-Codex handoff without copying a chat transcript by hand. Keep the same workflow available when the native Quil and Vegavis client arrives.

The first daily-use acceptance run is one real SexOS change with a planner, two branch workers, and an x17 verifier. The team should exchange artifacts and review revisions in one project, know which heads were tested, and recover from a worker or device interruption without losing the task history.
