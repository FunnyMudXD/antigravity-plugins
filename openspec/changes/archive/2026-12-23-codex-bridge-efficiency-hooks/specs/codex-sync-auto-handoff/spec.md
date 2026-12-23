## ADDED Requirements

### Requirement: 同步调用默认启用软等待上限并超时平滑转后台
系统 SHALL 在全局配置中新增 `defaultSyncWaitSec`（默认 `90`，允许范围 `0–150` 秒），并在 `codex_exec`、`codex_resume`、`codex_review` 中支持可选数值参数 `sync_wait_sec`。当调用方未传 `background: true` 时，服务端 MUST 以后台方式管理子进程并在服务端同步等待最多 `sync_wait_sec` 秒：
- 若任务在软等待上限内进入终态（`completed` / `failed` / `cancelled`），服务端 MUST 直接返回完整的最终结果；
- 若达到 `sync_wait_sec` 仍处于 `running`，服务端 MUST NOT 终止子进程，而是立即返回 `status: "running"`、`handoffToBackground: true`、`job_id`、当前已耗时与最近一条事件摘要，供调用方继续通过 `codex_job_status` 或生命周期 Hook 接管。

#### Scenario: 快任务在同步软上限内直接一次返回终态结果
- **WHEN** 调用方调用 `codex_exec` 未传 `background`（默认 `sync_wait_sec = 90`），且任务在 25 秒内完成
- **THEN** `codex_exec` 直接返回 `status: "completed"` 及完整的改动文件与总结，无需二次调用 `codex_job_status`

#### Scenario: 长任务超过同步软上限后无损转为后台任务
- **WHEN** 调用方调用 `codex_exec` 未传 `background`（默认 `sync_wait_sec = 90`），且 90 秒后子进程仍在运行
- **THEN** 服务端保持子进程继续运行，立即返回 `status: "running"`、`handoffToBackground: true`、`job_id` 与最新进度摘要，避免触发 MCP 客户端硬超时

#### Scenario: 显式传入 background=true 或 sync_wait_sec=0 时立即返回
- **WHEN** 调用方显式传入 `background: true` 或 `sync_wait_sec: 0`
- **THEN** 服务端不阻塞等待，立即返回 `status: "running"` 与 `job_id`
