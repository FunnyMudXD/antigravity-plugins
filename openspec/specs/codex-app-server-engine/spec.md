# codex-app-server-engine Specification

## Purpose
TBD - created by archiving change codex-app-server-dual-engine. Update Purpose after archive.
## Requirements
### Requirement: Dual-engine configuration and routing with automatic fallback
The system SHALL support a configurable execution engine mode (`auto`, `app-server`, `exec`) defaulting to `auto`. For `codex_exec` and `codex_resume`, `auto` mode SHALL prefer the `app-server` engine and automatically fall back to the `exec` engine if `app-server` startup or `initialize` handshake fails. `codex_review` SHALL continue using the `exec` (`codex review`) engine.

#### Scenario: Auto mode succeeds on app-server
- **WHEN** `codex_exec` or `codex_resume` is invoked with `engine` omitted (defaulting to `auto`) and `codex app-server --stdio` starts and completes `initialize`
- **THEN** the task runs on the `app-server` engine, persists `engine: "app-server"` and `engineFallback: false`, and returns the normal structured job summary including `threadId`

#### Scenario: Auto mode falls back to exec on startup failure
- **WHEN** `codex_exec` or `codex_resume` is invoked in `auto` mode and `codex app-server --stdio` fails to start or fails `initialize`
- **THEN** the system records a fallback warning event, transparently executes the task via the `exec` engine, and persists `engine: "exec"` and `engineFallback: true`

#### Scenario: Explicit app-server lock does not silently fall back
- **WHEN** a caller explicitly passes `engine: "app-server"` (or locks config `engine: "app-server"`) and `app-server` startup or handshake fails
- **THEN** the task fails with an explicit diagnostic error instead of silently falling back to `exec`

#### Scenario: codex_review stays on exec engine
- **WHEN** `codex_review` is invoked under default `engine: "auto"` configuration
- **THEN** the task executes via the `exec` (`codex review`) engine and preserves all existing scope flags and structured review contracts

### Requirement: Singleton lazy-started app-server client with idle reclamation and crash convergence
The system SHALL manage a singleton lazy-started `codex app-server --stdio` child process that multiplexes concurrent tasks by `threadId`, reclaims itself gracefully via `stdin.end()` after an idle timeout with zero active turns, and converges all in-flight tasks to `failed` while releasing write locks if the process crashes unexpectedly.

#### Scenario: Concurrent tasks share one app-server process
- **WHEN** two concurrent `codex_exec` tasks run on the `app-server` engine
- **THEN** only one `codex app-server --stdio` process is spawned and notifications are routed independently by `threadId`

#### Scenario: Idle reclamation closes process gracefully
- **WHEN** all active `app-server` turns have completed and the idle threshold elapses
- **THEN** the client closes `stdin` to shut down the process gracefully (with forced tree-kill fallback only after a grace period) and transparently restarts a new process on the next request

#### Scenario: Unexpected app-server crash converges active jobs
- **WHEN** the `app-server` process exits unexpectedly while one or more jobs are `running`
- **THEN** every affected running job transitions to `failed` with a diagnostic error, its write-guard lock is released, and subsequent requests spawn a fresh `app-server` process

### Requirement: Non-interactive autonomy and defensive ServerRequest handling
The system SHALL invoke `app-server` sessions with `approvalPolicy: "never"` and SHALL defensively reject any unexpected incoming JSON-RPC `ServerRequest` (such as approval or user-input prompts) while recording a warning event on the associated job so the transport never deadlocks.

#### Scenario: Unexpected approval ServerRequest is declined safely
- **WHEN** `app-server` sends a `ServerRequest` (e.g., `item/commandExecution/requestApproval` or `item/fileChange/requestApproval`) during a running turn
- **THEN** the client responds immediately with a decline/error response without hanging the turn and logs a structured warning event on the job timeline

### Requirement: Real-time rate limit caching via app-server notifications
The system SHALL capture `account/rateLimits/updated` notifications from the active `app-server` connection and prefer fresh cached or live hot-connection `account/rateLimits/read` results over spawning one-off CLI probes.

#### Scenario: Live notification populates rate limit cache
- **WHEN** `app-server` emits an `account/rateLimits/updated` notification during task execution
- **THEN** `codex-account` reflects the updated rate limit snapshot without spawning an extra CLI process

