## ADDED Requirements

### Requirement: PreInvocation 仅在存在未读关键事件时注入固定模板提醒
插件 SHALL 通过 `hooks.json` 注册零外部依赖的 `PreInvocation` 钩子脚本 `hooks/codex-bridge-hook.mjs`。当钩子被触发时，脚本 MUST 按 `conversation_id` 快速检查本机持久化任务状态；仅当本对话存在未读（未 ACK）的终态任务（`completed` / `failed`）或新触发的 `stalled` 告警，且插件配置 `enableHooks !== false` 时，脚本才向宿主输出精简固定模板系统提醒（仅包含计数、状态类型与 `job_id`），引导主模型调用 `codex_job_status(job_id)` 查看详情。脚本 MUST NOT 将任何 Codex 自由文本（如 `lastMessage` 或命令输出）拼入提醒内容，且在异常、文件缺失或无事件时 MUST 静默返回 `{}` 并以退出码 `0` 结束（fail-open）。

#### Scenario: 本对话存在未读终态任务时触发一次固定模板提醒
- **WHEN** 本对话 `conv-1` 下有一个已完成且尚未被 `codex_job_status` 读取的任务 `job_1`，且主模型发起下一轮工具调用触发 `PreInvocation`
- **THEN** 钩子脚本输出包含 `job_1` 与固定模板文案的提醒 JSON，不包含任何 Codex 回复正文，且退出码为 `0`

#### Scenario: 其他对话的未读事件不干扰当前对话
- **WHEN** 仅对话 `conv-2` 存在未读终态任务，而当前触发 `PreInvocation` 的是 `conv-1`
- **THEN** 钩子脚本输出 `{}`，不注入任何提醒

#### Scenario: 同事件连续工具轮次节流防刷屏
- **WHEN** `job_1` 已在最近一次 `PreInvocation` 提醒过且状态与 `stallCount` 未发生新变化，且尚未超过节流窗口
- **THEN** 钩子脚本不再重复输出相同提醒，避免刷屏消耗上下文

### Requirement: 调用 codex_job_status 读取详情后自动消警（ACK）
系统 SHALL 在 `JobStore` 中为每个任务维护通知确认状态（如 `notifiedAckVersion` 或 `ackedAt` / `ackedStallCount`）。当主模型调用 `codex_job_status(job_id)` 读取该任务的当前终态或停滞状态后，服务端 MUST 自动将该任务的当前状态标记为已读（ACK）并持久化，使后续 `PreInvocation` 不再针对该已读状态重复提醒。

#### Scenario: 读取终态任务详情后清除未读提醒
- **WHEN** `job_1` 处于 `completed` 且此前触发过 `PreInvocation` 提醒，随后主模型调用 `codex_job_status(job_id: "job_1")`
- **THEN** 服务端将 `job_1` 标记为已读并落盘，下一次 `PreInvocation` 不再提醒 `job_1`

#### Scenario: 任务从停滞恢复后再次停滞或完成时重新产生未读事件
- **WHEN** `job_1` 的第 1 次 `stalled` 已被 `codex_job_status` 读取消警，随后任务继续执行并最终进入 `completed`
- **THEN** `completed` 状态产生新的未读事件版本，下一次 `PreInvocation` 正常提醒 `job_1` 已完成

### Requirement: Stop 停机前对仍在运行的后台任务兜底提醒一次
插件 SHALL 在 `hooks.json` 中注册 `Stop` 钩子指向 `hooks/codex-bridge-hook.mjs`。当客户端发出正常停机信号且当前对话仍存在至少一个 `status === "running"` 的后台任务（且该任务尚未触发过停机兜底提醒）时，钩子 MUST 输出一次固定模板兜底提醒，并将该任务标记为已触发停机兜底，防止同一任务反复阻断停机。

#### Scenario: 对话准备彻底停机但仍有运行中任务时兜底一次
- **WHEN** `conv-1` 存在运行中任务 `job_2` 且尚未触发过 `Stop` 兜底，客户端触发 `Stop` 钩子
- **THEN** 钩子输出提醒主模型挂起等待或知悉 `job_2` 仍在后台运行，并记录 `job_2` 已触发过停机兜底

#### Scenario: 同一运行中任务第二次触发 Stop 时不再拦截
- **WHEN** `job_2` 已经触发过一次 `Stop` 兜底提醒，客户端再次触发 `Stop`
- **THEN** 钩子返回 `{}` 放行停机
