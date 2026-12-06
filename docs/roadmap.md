# Product roadmap

Last checked on 2026-12-07. The release, GitHub main, local working copy, and
deployed Workers are separate version baselines.

| Baseline | Confirmed capabilities |
| --- | --- |
| [Release v4.0.0](https://github.com/hpigu/AIProjectDashboard/releases/tag/v4.0.0) | Adds project knowledge and local Task Git Explorer. Uses structured verification for completion and follows project instructions for Git operations. |
| [Previous release v3.3.0](https://github.com/hpigu/AIProjectDashboard/releases/tag/v3.3.0) | Board-managed project Git workflow, signed acceptance, parallel workers without role or project quotas, and a separately deployed Workers/D1 option. |
| [GitHub main at 70da735](https://github.com/hpigu/AIProjectDashboard/commit/70da735a1195e56c7a9fe2bdfef7000c627d525a) | Git operations follow each project's instructions and the user's authorization. Project knowledge is available. Assignees close tasks with structured verification, and separate TEST tasks can record independent QA. Historical policies and signed records are preserved. [PR #41](https://github.com/hpigu/AIProjectDashboard/pull/41) · [PR #42](https://github.com/hpigu/AIProjectDashboard/pull/42) · [PR #43](https://github.com/hpigu/AIProjectDashboard/pull/43) |
| Deployed Workers/D1 | Check the active Web and MCP versions separately. Use MCP `tools/list` to confirm the tools the deployment exposes. See [deployment acceptance](cloud-rollout.md#上線驗收項目). |

## Task Git Explorer

Java can inspect approved local repositories from task details. Workers continue
to provide shared task and knowledge data. Their Git routes report that local
Git is unavailable.

## Existing coordination and navigation

- Agents claim the next eligible task for their project and category using
  `claim_next_task`. The board applies task order and prerequisite checks, and
  the claim token protects ownership. Routine claiming requires no manual task
  assignment. See the [claiming contract](mcp-tools.md#worker-lifecycle).
- The home page already has a shortcut to show projects with blockers. Each
  project has a **Claimable** filter and a dependency graph. Project knowledge
  has its own tab in GitHub main. Managers can find drafts by searching project
  knowledge with `status=DRAFT`. See the [main dashboard](https://github.com/hpigu/AIProjectDashboard/blob/70da735a1195e56c7a9fe2bdfef7000c627d525a/src/main/resources/static/app.js#L240)
  and [knowledge tools](https://github.com/hpigu/AIProjectDashboard/blob/70da735a1195e56c7a9fe2bdfef7000c627d525a/docs/mcp-tools.md#project-knowledge).

## Delivery and validation

| Area | Current state | Remaining evidence |
| --- | --- | --- |
| Release | v4.0.0 publishes Linux x64 and macOS arm64/x64 JARs, a Windows x64 ZIP, and checksums. | Record clean external installations with the current packages. |
| Windows | The ZIP includes a JDK 21 runtime. CI covers lifecycle and update rollback. | Run the [Windows Sandbox checklist](windows-sandbox-clean-install-checklist.md) against the latest ZIP and record SmartScreen, non-admin startup, shutdown, and data paths. |
| macOS/Linux | Platform JARs require JDK 21. | Record clean setup against the current release instructions. |
| Agent clients | Claude Code and Codex CLI paths are documented. Plugin-page updates were tested in Codex and Claude Desktop. | Time the first graphical installation through the first task on a clean client. Record where external users get stuck. |
| Language | The browser supports English and Traditional Chinese. | MCP descriptions, role instructions, CLI output, and most errors remain primarily Traditional Chinese. |
| CI | Java, Workers, and Chrome regression suites are in use. | Treat each result as evidence for its tested revision and environment. |

## Deferred work

Prioritize individual capabilities when actual usage shows a gap.

- Archive-before-delete with audit coverage if users frequently need permanent project deletion.
- Export/import if users need to move or analyze board data outside its current backend.
- Cycle-time and throughput reports if users need delivery or role measurements.
- Priority, dates, estimates, and labels if task order and dependencies are insufficient.
- Webhooks if current notifications fail to reach the person responsible for a blocker.
- Static analysis and coverage gates when contributor volume justifies them.

## Product boundaries

The board coordinates coding agents through atomic claims, prerequisites,
structured blockers, and completion evidence. MCP handles writes and the browser
uses read-only REST and SSE. Local H2 and Workers/D1 each have their own backups,
upgrades, and restore procedures.

Public multi-tenant hosting, horizontal scaling of the Java SSE registry, and
implicit server or plugin updates remain outside the supported scope. Docker
packaging remains deferred while the supported lifecycle, backup, and recovery
procedures are host-process based.
