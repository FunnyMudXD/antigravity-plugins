## ADDED Requirements

### Requirement: 任务支持 group_id 与 phase 元数据持久化及返工继承
系统 SHALL 在 `codex_exec`、`codex_review`、`codex_resume` 中支持可选参数 `group_id`（任务组标识）与 `phase`（阶段标识），并在 `JobStore` 中持久化为 `groupId` 与 `phase` 字段（旧版 `jobs.json` 缺失时默认补齐为空字符串）。当调用 `codex_resume` 且未显式传入 `group_id` 时，系统 MUST 自动从原会话任务继承 `groupId`。

#### Scenario: 派发同组不同阶段的任务并持久化元数据
- **WHEN** 调用方以相同的 `group_id: "grp-auth"` 分别派发 `phase: "discover"` 的只读任务与 `phase: "implement"` 的写任务
- **THEN** 两个任务在 `JobStore` 与磁盘 `jobs.json` 中均记录 `groupId: "grp-auth"` 及各自的 `phase` 值，且可通过 `app_get_dashboard_state` 透出

#### Scenario: codex_resume 留空 group_id 时自动继承原任务分组
- **WHEN** 原任务 `job_1`（`threadId: "th_1"`）带有 `groupId: "grp-auth"`，随后调用 `codex_resume(thread_id: "th_1", prompt: "修复单测")` 且未传 `group_id`
- **THEN** 新建的返工任务自动继承 `groupId: "grp-auth"`

### Requirement: codex_job_status 支持按 job_ids 或 group_id 联合等待与批量自动 ACK
系统 SHALL 扩展 `codex_job_status`，除保留既有单 `job_id` 与无参列表行为外，支持可选参数 `job_ids`（任务 ID 数组）、`group_id`（按组查询）与 `wait_mode`（`any` | `all`，默认 `any`）。当 `wait_sec > 0` 且存在运行中目标任务时：
- `wait_mode: "any"` MUST 在任一原本处于 `running` 状态的目标任务进入终态（`completed` / `failed`）或触发新一次停滞（`stalled`）时立即唤醒返回（不得因集合中先前已完成的任务导致瞬间空转）；
- `wait_mode: "all"` MUST 等待直到所有目标任务均离开 `running` 状态或达到 `wait_sec` 超时。
返回批量查询结果前，系统 MUST 对本次命中的所有目标任务统一执行未读通知确认（ACK）并落盘，使 `PreInvocation` Hook 不再针对这些任务的已读状态重复提醒。

#### Scenario: wait_mode=any 在同组任一运行中任务先完成时立即唤醒
- **WHEN** 同一 `group_id` 下有 2 个 `running` 任务（`job_a` 很快完成，`job_b` 仍在运行），调用 `codex_job_status(group_id: "grp-1", wait_sec: 30, wait_mode: "any")`
- **THEN** `job_a` 完成后立即返回，响应中包含组内两个任务的最新状态与汇总计数，且 `job_a` 被标记为已读（ACK）

#### Scenario: 组内已有已完成任务时再次调用 wait_mode=any 不会瞬间空转
- **WHEN** `group_id: "grp-1"` 中 `job_a` 已处于 `completed`、`job_b` 仍处于 `running`，再次调用 `codex_job_status(group_id: "grp-1", wait_sec: 30, wait_mode: "any")`
- **THEN** 服务端阻塞等待 `job_b` 完成、触发新停滞或达到 `wait_sec` 超时，而不会因 `job_a` 已完成而立即返回

#### Scenario: wait_mode=all 等待全组任务结束后统一返回并批量消警
- **WHEN** 调用 `codex_job_status(job_ids: ["job_a", "job_b"], wait_sec: 30, wait_mode: "all")`
- **THEN** 服务端等待 `job_a` 与 `job_b` 全部进入终态后返回完整结果，且两个任务的终态均完成 ACK

### Requirement: codex_job_cancel 支持按组或按列表批量终止运行中任务
系统 SHALL 扩展 `codex_job_cancel`，允许调用方在 `job_id`、`job_ids`、`group_id` 中至少提供一个参数。当传入 `group_id` 或 `job_ids` 时，服务端 MUST 终止目标集合中所有 `status === "running"` 的子进程树，跳过已结束任务并如实记录每条结果与汇总计数。

#### Scenario: 按 group_id 一键终止同组运行中任务
- **WHEN** `group_id: "grp-1"` 下有 2 个 `running` 任务与 1 个 `completed` 任务，调用 `codex_job_cancel(group_id: "grp-1")`
- **THEN** 2 个运行中任务均被终止且状态转为 `failed`，1 个已完成任务保持原状并计入跳过数，返回结构化批量取消摘要

### Requirement: 指挥台最小增量透出 group 与 phase 只读徽章
指挥台前端 `ui/src/app.ts` SHALL 仅在现有任务元信息徽章区域追加只读的 `groupId` 与 `phase` 徽章展示，MUST NOT 修改既有布局结构或 `styles.css` 中的既有样式规则。

#### Scenario: 带分组与阶段的任务在指挥台展示只读徽章
- **WHEN** 任务快照包含非空的 `groupId` 或 `phase`
- **THEN** 指挥台在现有任务徽章区渲染对应的只读徽章，无分组/阶段的任务不渲染多余占位
