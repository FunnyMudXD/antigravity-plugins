# codex-thread-fork Specification

## Purpose
TBD - created by archiving change codex-app-server-dual-engine. Update Purpose after archive.
## Requirements
### Requirement: Independent codex_fork MCP tool for branching sessions
The system SHALL expose an independent MCP tool `codex_fork` that branches an existing Codex thread via `app-server` `thread/fork`, starts a new turn with the supplied `prompt`, persists `parentThreadId` alongside the new `threadId` in `JobStore`, and reuses existing `worktree`, write-guard (`CONCURRENT_WRITE_CONFLICT`), rule propagation, structured output, `group_id`/`phase`, and sync-handoff behavior.

#### Scenario: Fork by job_id and run in isolated worktree
- **WHEN** `codex_fork` is called with `job_id` of a completed persistent job, a `prompt`, and `worktree: true`
- **THEN** the server resolves the parent `threadId`, invokes `thread/fork` to obtain a distinct new `threadId`, executes the new turn inside an isolated worktree, and persists both `threadId` and `parentThreadId` on the new job

#### Scenario: Fork by thread_id respects write-guard conflict protection
- **WHEN** `codex_fork` is called with `sandbox: "workspace-write"` and `worktree: false` on a directory that already has an active non-isolated write job
- **THEN** the server rejects the request with `CONCURRENT_WRITE_CONFLICT` unless `allow_concurrent_write: true` is explicitly passed

### Requirement: Protocol guardrails for ephemeral threads during fork
The system SHALL enforce the `codex app-server` rollout constraints for `thread/fork`: rejecting attempts to fork from a known `ephemeral: true` parent job before calling RPC, and automatically adding `excludeTurns: true` whenever a persistent parent thread is forked with `ephemeral: true`.

#### Scenario: Reject forking an ephemeral parent job
- **WHEN** `codex_fork` targets a `job_id` or known `thread_id` whose recorded job ran with `ephemeral: true`
- **THEN** the server fails fast before issuing `thread/fork` with a clear Chinese error stating that ephemeral sessions have no persisted rollout and cannot be forked

#### Scenario: Ephemeral fork of persistent parent sets excludeTurns automatically
- **WHEN** `codex_fork` is invoked with `ephemeral: true` against a persistent parent thread
- **THEN** the server includes `excludeTurns: true` in the `thread/fork` RPC parameters so the fork succeeds cleanly

