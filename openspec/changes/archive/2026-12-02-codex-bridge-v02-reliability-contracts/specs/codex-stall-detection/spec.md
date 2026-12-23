## ADDED Requirements

### Requirement: 持续记录任务事件心跳时间戳
系统 SHALL 为每个运行中的 Codex 任务维护最近一次有效输出或结构化事件的时间戳 `lastEventAt`，以及停滞状态字段 `stalled`（布尔值）和 `stallCount`（累计触发次数）。每当子进程收到有效的 JSONL 事件或非空标准输出/标准错误日志行时，系统 MUST 刷新 `lastEventAt`；若任务此前处于 `stalled: true` 状态，收到新活动后系统 MUST 将 `stalled` 重置为 `false`。

#### Scenario: 子进程持续产出事件时刷新心跳并清除停滞标记
- **WHEN** 任务处于 `running` 且曾因静默被标记为 `stalled: true`，随后子进程输出了新的 JSONL 事件或日志行
- **THEN** 系统刷新 `lastEventAt` 为当前时间，并将 `stalled` 重置为 `false`，不中断子进程执行

#### Scenario: 读取缺少心跳字段的历史任务记录
- **WHEN** `JobStore` 从磁盘加载旧版本 `jobs.json` 中的历史任务记录，且记录中不存在 `lastEventAt`、`stalled` 或 `stallCount`
- **THEN** 系统自动以 `updatedAt` 或 `createdAt` 兜底 `lastEventAt`，并将 `stalled` 设为 `false`、`stallCount` 设为 `0`，确保向前兼容

### Requirement: 静默超时触发软告警并提前唤醒阻塞等待
系统 SHALL 支持通过工具参数 `idle_timeout_sec` 或全局配置 `defaultIdleTimeoutSec`（默认 `90` 秒）启用静默卡死检测；当运行中任务距离 `lastEventAt` 超过 `idle_timeout_sec` 且尚未结束时，默认模式（`auto_cancel_on_stall: false`）MUST NOT 强制终止子进程，而是向时间线追加 `stall` 警告事件、递增 `stallCount`、设置 `stalled: true`，并立刻唤醒正在等待该任务的 `codex_job_status(wait_sec > 0)` 调用。

#### Scenario: 任务静默超时触发软告警并唤醒 waitForJob
- **WHEN** 某任务的 `idle_timeout_sec` 为 `90`、`auto_cancel_on_stall` 为 `false`，且主模型正在执行 `codex_job_status(job_id, wait_sec: 90)` 长等待，期间子进程连续 90 秒无任何输出
- **THEN** 服务端将任务标记为 `stalled: true`、在时间线写入 `stall` 警告并立即返回 `codex_job_status` 结果，返回内容中包含 `stalled: true`、`idleSec` 及最近一条活动事件摘要，且子进程仍在运行

#### Scenario: 默认不重复在同一停滞周期内刷屏告警
- **WHEN** 任务已被标记为 `stalled: true` 且期间仍没有任何新事件
- **THEN** 系统在本次停滞周期内仅记录一次 `stall` 警告事件，直到子进程重新恢复输出后再次发生停滞或达到硬超时 `timeout_sec`

### Requirement: 支持按参数或配置关闭检测与开启自动终止
系统 MUST 支持通过 `idle_timeout_sec: 0` 关闭单次任务的静默检测，并支持通过参数 `auto_cancel_on_stall: true` 或配置 `autoCancelOnStall: true` 在静默超时时自动终止运行中的子进程树。

#### Scenario: 显式关闭静默检测
- **WHEN** 调用方传入 `idle_timeout_sec: 0`
- **THEN** 系统跳过该任务的静默卡死检测，仅受全局硬超时 `timeout_sec` 约束

#### Scenario: 显式开启停滞自动终止
- **WHEN** 任务开启了 `auto_cancel_on_stall: true` 且静默时间超过 `idle_timeout_sec`
- **THEN** 系统在时间线记录停滞超时原因，终止对应的 `codex-cli` 子进程树，并将任务状态标记为 `failed`（或按取消/超时终态落盘），同时唤醒等待中的 `codex_job_status`
