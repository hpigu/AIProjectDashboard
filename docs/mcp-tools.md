# MCP tools and read APIs

[Back to README](../README.md) · [繁體中文](../README.zh-TW.md)

MCP is the only write surface. The browser UI and every REST endpoint are
read-only.

## Planning and queries

The server exposes these tools, but each client decides which tools an agent may
call. The default workers receive the knowledge search, detail and submission tools, `get_role`, and the lifecycle tools in the
next section; the leader handles planning and global queries.

| Tool | Purpose |
|---|---|
| `create_project(name, description?)` | Create a project. Names are trimmed and deduplicated case-insensitively. |
| `create_tasks(projectId, tasks[])` | Create 1–50 tasks. Titles are limited to 300 characters. Dependencies can use `dependsOnIndexes` or `dependsOnTaskIds`. |
| `list_tasks(projectId?/projectName?, status?, category?, includeDescription?)` | Read tasks and progress. Provide either project ID or exact case-insensitive name. |
| `list_roles(projectName?)` | List generic roles, with project overrides replacing roles of the same name. |
| `get_role(name, projectName?)` | Return the project override when present, otherwise the generic role. |

## Project knowledge

Use the exact project name on each call. Knowledge is reference material subject
to current repository rules. The creator label is supplied by the submitter.
Store a sanitized finding and link to the source task for its history, changed
files, commit and verification evidence. Never copy credentials, customer data or raw logs.
A keyword search returns metadata, source references, and a `summary` with up to
the first 160 Unicode code points of the body. Fetch the full body only when relevant. A known ID may be inspected through MCP in any state.

| Tool | Behavior |
|---|---|
| `submit_knowledge_draft(projectName, kind, title, content, createdBy, tags?, sourceTaskId?, sourceCommit?)` | Create a DRAFT. Kinds are DECISION, CONVENTION, PITFALL and TROUBLESHOOTING. Source tasks must belong to the named project. |
| `search_knowledge(projectName, query?, limit?, status?)` | Search by keyword. Defaults to ACTIVE and 10 results. Maximum 30. Specify DRAFT to find pending reviews or DEPRECATED for history. |
| `get_knowledge(projectName, knowledgeId)` | Read full content, status, revision and provenance. |
| `revise_knowledge_draft(projectName, knowledgeId, expectedRevision, kind, title, content, tags?, sourceTaskId?, sourceCommit?)` | Management only. Replace the draft fields, retaining the original creator and timestamp. |
| `review_knowledge(projectName, knowledgeId, expectedRevision, status)` | Management only. Approve a DRAFT as ACTIVE, or retire a DRAFT or ACTIVE entry as DEPRECATED. Retirement keeps the record for traceability. |

For example, Session A submits a PITFALL about a flaky test with its source task.
The manager reads its detail, checks the evidence and calls `review_knowledge`
with that ID, the revision just read and status ACTIVE. Session B searches the same
project for the test name and fetches the matching detail. After retirement the
entry disappears from the default search. Publish a corrected finding as a new draft.

## Task Git Explorer (local Java)

| Tool | Purpose |
|---|---|
| `register_local_git_repository(projectId, repositoryKey, name)` | Register a server-approved working directory by alias. Management authorization required. |
| `list_local_git_repositories(projectId)` | List repository IDs, display names and availability for a project. |
| `link_task_git_repository(taskId, repositoryId, branch?, worktreeId?)` | Associate a task with a registered repository in the same project and optionally set branch context and the default worktree. Management authorization required. |
| `link_task_git_commit(taskId, repositoryId, sha, branch?, worktreeId?)` | Associate another immutable commit version with the task. Management authorization required. |
| `get_task_git_references(taskId)` | Read linked repositories, worktrees and verified or unverified commit references. |

The Git tools are available on the integrated Java build. Workers can continue
reporting commit references through the existing lifecycle tools. Repository
authorization and browser usage are in the [Task Git Explorer guide](task-git-explorer.md).

## Worker lifecycle

Workers claim the next eligible task themselves through MCP. Task order and prerequisites determine eligibility.

| Tool | Purpose |
|---|---|
| `claim_next_task(projectName, category, assignee)` | Atomically claim the first TODO task whose prerequisites are all DONE. Assignee is leader-provided and limited to 60 characters. |
| `block_task(taskId, claimToken?, reasonType, detail, blockingTaskIds?, expectedVersion?)` | Mark the worker's task BLOCKED with structured evidence. |
| `report_implementation(taskId, claimToken?, summary, verificationResults, changedFiles?, commitRef?, expectedVersion?)` | Save implementation/self-test declarations without changing IN_PROGRESS/BLOCKED or unlocking dependencies. FAILED/NOT_RUN require detail. |
| `complete_task(taskId, claimToken?, summary, verificationResults, changedFiles?, commitRef?, expectedVersion?)` | Complete an IN_PROGRESS or BLOCKED task with verification evidence. |
| `update_task_status(taskId, status, note?, claimToken?)` | Compatibility status endpoint. Resume with IN_PROGRESS and release with TODO. All tasks must use complete_task to reach DONE. |

## Leader-only operations

Archive, restore, and role writes require explicit authorization from the user in
the current conversation. A generic request to finish or clean up is not enough.

| Tool | Purpose |
|---|---|
| `reset_task_claim(taskId, note?)` | Recover a task after confirming that its worker lost the claim token. |
| `preview_archive_project(projectName)` | Read the archive impact and current IN_PROGRESS assignees. |
| `archive_project(projectName, reason, inProgressConfirmed?)` | Archive after preview. Active work requires a second explicit confirmation. |
| `restore_project(projectName, reason)` | Restore an archived project. |
| `update_task_details(taskId, title?, description?, category?, expectedVersion)` | Patch the specification of a TODO or BLOCKED task. |
| `set_task_dependencies(taskId, prerequisiteTaskIds, expectedVersion)` | Replace the complete prerequisite set of a TODO task. |
| `upsert_role(name, category?, instructions, projectName?)` | Create or replace generic or project-specific role instructions. |

## Task states and categories

```text
TODO --claim_next_task--> IN_PROGRESS --complete_task--> DONE
                              |  ^
                              |  |
                         block_task
                              |  |
                              v  |
                           BLOCKED --complete_task--> DONE
```

Categories are `BACKEND`, `FRONTEND`, `TEST`, `INFRA`, `DOC`, and `OTHER`.
Missing or unknown categories normalize to `OTHER`.

## Scheduling and claims

Roles have no quotas within or across projects. The leader accounts for actual
platform sessions, dependencies, and file/resource conflicts. Claims retain
compare-and-swap and at most three retries. Distinguish dependency waiting,
no TODO tasks, and contention. The server does not automatically reclaim claims
from sessions that appear offline.

- A TODO task must be claimed before it can become IN_PROGRESS or BLOCKED.
- Returning a task to TODO clears `assignee` and `claimed_at`.
- Updates use optimistic locking. On a version conflict, read the task again
  before retrying.
- Claims are ordered by `sort_order`, then task ID.

## Dependencies

`sort_order` applies only within one category. Cross-category prerequisites use:

- `dependsOnIndexes`: 1-based positions earlier in the same create batch;
- `dependsOnTaskIds`: IDs of existing tasks in the same project.

`claim_next_task` skips candidates with unfinished prerequisites so unrelated work
can proceed. If every candidate is waiting, it reports the blocking prerequisites
instead of saying that no tasks exist. Dependency filtering does not change the
atomic compare-and-swap claim operation.

## Completion and blockers

Use `complete_task` with the claim token, a completion summary, and at least one
verification result. A FAILED result blocks completion. A NOT_RUN result requires
an explanation. Use `report_implementation` to record interim work. The task drawer
displays the completion report. DONE tasks satisfy downstream prerequisites.
See [task completion](acceptance-protocol.md) for details.

`block_task` accepts these reason types:

- `DEPENDENCY`
- `USER_INPUT`
- `TECHNICAL`
- `ENVIRONMENT`
- `EXTERNAL`
- `OTHER`

`detail` is required. `DEPENDENCY` also requires at least one task ID from the
same project.

## Claim tokens

A successful claim returns a token. Tasks that store a token hash require the
same token for block, complete, and status operations. Older tasks without a hash
remain backward compatible.

Keep tokens only in worker and leader context. Never write them to files, commits,
task logs, or user-facing instructions.

## Client boundary

Management tools, including archive preview, are denied by default. Java
requires a leader-only BOARD_MANAGEMENT_TOKEN Bearer credential (at least 32
characters); Workers requires a verified deviceId listed in MANAGEMENT_DEVICE_IDS.
Workers must not receive management credentials or acceptance signing keys.
Authorization audit records attempts, not business success. These scoped
boundaries are not general caller identity or company SSO; keep local MCP on
localhost. See [authorization boundaries](authorization-boundaries.md).

The five default workers receive only:

- `get_role`
- `search_knowledge`, `get_knowledge`, `submit_knowledge_draft`
- `claim_next_task`
- `block_task`
- `report_implementation`
- `complete_task`
- `update_task_status`

Instructions returned by `get_role` may narrow this list but cannot expand it.
Use MCP `tools/list` or the `tools` field from `/api/health` as the authoritative
runtime tool list.

## Read-only HTTP endpoints

| Endpoint | Purpose |
|---|---|
| `GET /api/projects` | Project summaries with name-prefix and status filters |
| `GET /api/projects/{id}/board` | Project status and tasks grouped for the board view |
| `GET /api/projects/{id}/knowledge?query=&limit=10` | Search ACTIVE knowledge summaries |
| `GET /api/projects/{id}/knowledge/{knowledgeId}` | Full ACTIVE entry with sources |
| `GET /api/projects/{id}/dependencies` | Dependency graph nodes and edges |
| `GET /api/projects/{id}/tasks/{taskId}` | Task detail |
| `GET /api/projects/{id}/tasks/{taskId}/history` | Status history, blocker data, and completion evidence |
| `GET /api/projects/{id}/tasks/{taskId}/acceptance` | Versioned acceptance summary, blockers, digests, and signed event history |
| `GET /api/tasks/{taskId}/git` | Linked local repositories, worktrees and commit references (Java) |
| `GET /api/tasks/{taskId}/git/diff` | Bounded, read-only commit, index or working-tree diff (Java) |
| `GET /api/roles` | Role instructions; accepts `projectName` |
| `GET /api/events` | Server-sent task and project events |
| `GET /api/health` | Version, commit, registered tools, and start time |
| `GET /api/health/live` | Process liveness without a database check |
| `GET /api/health/ready` | Database, migration, and MCP registration readiness |
| `GET /api/diagnostics` | Migration, SSE, project/task, backup, and disk-capacity diagnostics |

The dependency graph can only mark a task as `claimable` when the project is
active, the task is TODO, and its direct prerequisites are DONE. The MCP claim
call also checks the project's workflow and acceptance requirements.

## SSE limits

- `BOARD_SSE_MAX_CONNECTIONS`, default `32`: additional connections receive 503.
- `BOARD_SSE_CLIENT_QUEUE_CAPACITY`, default `128`: a slow client is disconnected
  when its queue fills, then the UI reconnects and reloads current state.

Event I/O runs outside MCP call threads. One slow browser tab cannot block an
agent tool call, and event order remains stable within each connection.
