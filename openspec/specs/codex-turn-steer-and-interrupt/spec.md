# codex-turn-steer-and-interrupt Specification

## Purpose
TBD - created by archiving change codex-app-server-dual-engine. Update Purpose after archive.
## Requirements
### Requirement: Mid-flight steering for running app-server jobs
The system SHALL expose an independent MCP tool `codex_job_steer` that sends a `turn/steer` RPC (`threadId`, `expectedTurnId`, text `input`) to a currently running `app-server` job and records a `steer` event in the job timeline.

#### Scenario: Successful mid-flight steer
- **WHEN** `codex_job_steer` is called with a `job_id` of a `running` `app-server` job that has an active `turnId` and a non-empty `prompt`
- **THEN** the server invokes `turn/steer` with the job's `threadId` and active `turnId`, appends a `steer` event to the job timeline, and returns a structured success payload containing `jobId`, `threadId`, and `turnId`

#### Scenario: Reject steering an exec-engine or finished job
- **WHEN** `codex_job_steer` is called for a job running on the `exec` engine or a job that is no longer `running`
- **THEN** the server returns an explicit Chinese error explaining why steering is unavailable and suggesting `codex_resume` when the job has already finished

#### Scenario: Handle turn completion race during steer
- **WHEN** `turn/steer` returns an RPC error because the target turn finished just before steering arrived
- **THEN** the server returns a clear error advising `codex_resume` and preserves the completed job's final result without corrupting its state

### Requirement: Graceful turn/interrupt cancellation for app-server jobs
When `codex_job_cancel` cancels a running `app-server` job, the system SHALL send `turn/interrupt` first and await graceful turn completion (falling back to local abort only on timeout or RPC failure), preserving the job's `threadId` for subsequent resume or fork operations.

#### Scenario: Cancel running app-server job via turn/interrupt
- **WHEN** `codex_job_cancel` is called for a running `app-server` job
- **THEN** the server sends `turn/interrupt` with the job's `threadId` and `turnId`, transitions the job to `cancelled` (single cancel) or `failed` (batch group cancel), releases its write-guard lock, and retains its `threadId`

#### Scenario: Fallback cancellation when turn/interrupt times out
- **WHEN** `turn/interrupt` does not complete within the interrupt grace timeout
- **THEN** the server still transitions the job out of `running` and releases its write-guard lock so the caller and workspace are not blocked

