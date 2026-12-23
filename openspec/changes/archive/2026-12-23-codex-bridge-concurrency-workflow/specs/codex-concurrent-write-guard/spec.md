## ADDED Requirements

### Requirement: 服务端默认拦截同一工作区的非 worktree 并发写任务
系统 SHALL 在派发 `sandbox === "workspace-write"` 且 `worktree !== true` 的任务（包括 `codex_exec` 与 `codex_resume`）前，检查 `JobStore` 中是否存在同一归一化 `cwd`（兼容 Windows 大小写与斜杠差异）上正在运行的非 `worktree` 写任务。若存在冲突且调用方未显式传入 `allow_concurrent_write: true`，服务端 MUST 拒绝启动新任务（不创建任务记录、不拉起子进程），并返回错误码 `CONCURRENT_WRITE_CONFLICT`、冲突任务 `conflictJobId` 以及明确的解决建议（等待完成、开启 `worktree: true` 或改用 `read-only`）。

#### Scenario: 同目录已有运行中写任务时拒绝第二个非 worktree 写任务
- **WHEN** 目录 `D:\repo\app` 上已有运行中的非 `worktree` `workspace-write` 任务 `job_1`，此时收到 `cwd: "d:/repo/app/"`、`sandbox: "workspace-write"`、`worktree: false` 的新 `codex_exec` 请求
- **THEN** 服务端直接返回 `isError: true` 且包含 `CONCURRENT_WRITE_CONFLICT` 与 `job_1`，不启动第二个子进程

#### Scenario: 显式传入 allow_concurrent_write=true 时允许绕过拦截
- **WHEN** 同目录已有运行中写任务，但新请求显式传入 `allow_concurrent_write: true`
- **THEN** 服务端放行并正常创建与启动新任务

### Requirement: 只读任务、代码审查与 worktree 隔离写任务允许自由并发
系统 MUST 始终允许以下任务与同目录运行中写任务自由并发，不得触发并发写拦截：
- `sandbox === "read-only"` 的 `codex_exec` 任务；
- `codex_review` 审查任务；
- 开启了 `worktree: true` 的 `codex_exec` 写任务。

#### Scenario: 同目录同时运行写任务与只读任务或 worktree 任务
- **WHEN** 目录 `D:\repo\app` 上已有运行中的非 `worktree` 写任务 `job_1`，同时派发一个 `sandbox: "read-only"` 任务和一个 `worktree: true` 的写任务
- **THEN** 两个新任务均正常启动，不触发 `CONCURRENT_WRITE_CONFLICT`
