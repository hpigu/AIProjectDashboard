# Changelog

User-facing changes follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [4.0.0] — 2026-12-07

### Added

- Project knowledge for sharing decisions and troubleshooting across sessions.
  Agents submit drafts, managers review them, and the dashboard displays approved
  entries and their sources.
- Task Git Explorer on local Java dashboards. Link approved repositories and
  view commit, staged, and working-tree diffs from task details.

### Changed

- Agents continue to claim tasks themselves. Assignees close tasks with
  structured verification results. Use a separate TEST task for independent QA.
- Seed only shared role instructions. Existing project role overrides are
  retained.

### Removed

- Board-managed project Git workflow drafts and owner approvals. Git operations
  follow each project's instructions and the user's authorization.
- Mandatory signed acceptance tools, endpoints, and completion gate. Historical
  policy and acceptance records remain in the database.

### Upgrade

- Upgrade the server and Codex or Claude plugin together to the same release tag.
- Java/H2 adds migrations V16 for project knowledge and V17 for Task Git
  Explorer. Workers/D1 adds project knowledge through its separate migration.
- Git Explorer runs on local Java with Git 2.31 or later and explicit repository
  authorization. Workers report local Git as unavailable.

## [3.3.0] — 2026-11-26

### Added

- Versioned project Git workflow planning, owner approval, and read-only board summaries.
- Signed requirement contracts, controlled execution evidence, independent acceptance gates, and management authorization audits for Java and Workers.
- QA flow-card guidance, browser verification fixtures, recovery tooling, and Workers CI.

### Changed

- Removed per-role and per-project worker quotas while preserving platform capacity, claims, dependencies, and resource conflict checks.
- Implementation reports no longer imply accepted completion; legacy records remain historical declarations.
- The board combines rapid updates into a single refresh. If the live connection
  drops, the board checks for updates periodically and resynchronizes on reconnect.
- Workers reads fewer rows for project search and uses fewer queries to select a
  task to claim. Java reads task prerequisites in batches.
- Pull requests now run browser regressions and packaging checks. Release packages
  are verified against the same tagged commit across all four supported platforms.

### Fixed

- Archived projects keep their task history and dependency graph, and show tasks
  as unclaimable until the project is restored.
- Java startup seeds only shared role defaults and preserves existing instructions.
  A project named `AgentDashboard` now uses shared defaults when it has no override.
- The first-task setup guide explains how to configure leader credentials and
  diagnose authorization errors.

## [3.2.1] — 2026-08-13

### Fixed

- Made Windows release startup and update checks reliable with paths containing
  spaces or non-ASCII characters.
- Fixed checksum parsing across PowerShell editions, locales, BOM-encoded files,
  and folded release manifests.
- Isolated release smoke tests from inherited board environment variables.
- Improved updater diagnostics and rollback test coverage.

## [3.2.0] — 2026-08-12

### Added

- Added an installable Codex plugin and Git-based plugin marketplace metadata.
- Added English and Traditional Chinese UI localization.
- Added scheduled H2 backups with independent retention buckets for startup,
  shutdown, and scheduled snapshots.
- Added bounded, asynchronous SSE delivery with per-client queues and a connection
  limit.
- Added dependency and task-detail read APIs.
- Added cross-platform release packages: JAR, macOS archive, Linux archive, and a
  Windows x64 ZIP with a bundled Java 21 runtime.
- Added explicit, rollback-safe stable-release updates and platform smoke tests.

### Changed

- Upgraded to Spring Boot 4.1 and Spring AI 2.0.
- Consolidated macOS/Linux service commands under `bin/board`.
- Hardened readiness checks, release permissions, and local-only defaults.

### Fixed

- Prevented slow SSE clients from blocking MCP write calls.
- Aligned QA role instructions with the worker tool allowlist.
- Fixed cross-platform installer, launcher, checksum, and rollback edge cases.

## [3.1.0] — 2026-08-06

### Added

- Added optional desktop notifications for BLOCKED tasks.
- Added task titles to status-change events.
- Added build version and commit information to health and diagnostics responses.

### Fixed

- Closed SSE connections during graceful shutdown.
- Sourced the MCP server version from the build instead of static configuration.
- Fixed Windows PowerShell 5.1 Java detection, stop handling, and UTF-8 log output.

## [3.0.0] — 2026-08-05

This version was not tagged and has no release assets.

### Added

- Added cross-platform service, backup, and restore scripts.
- Added first-run onboarding, CI, release automation, and security documentation.
- Added loopback Host/Origin protection and offline frontend assets.

### Fixed

- Fixed backup retention ordering, Java detection with `JAVA_TOOL_OPTIONS`, paths
  containing spaces, and terminal hangup handling.

[Unreleased]: https://github.com/hpigu/AIProjectDashboard/compare/v4.0.0...HEAD
[4.0.0]: https://github.com/hpigu/AIProjectDashboard/compare/v3.3.0...v4.0.0
[3.3.0]: https://github.com/hpigu/AIProjectDashboard/compare/v3.2.1...v3.3.0
[3.2.1]: https://github.com/hpigu/AIProjectDashboard/compare/v3.2.0...v3.2.1
[3.2.0]: https://github.com/hpigu/AIProjectDashboard/compare/v3.1.0...v3.2.0
[3.1.0]: https://github.com/hpigu/AIProjectDashboard/releases/tag/v3.1.0
[3.0.0]: https://github.com/hpigu/AIProjectDashboard/pull/1
