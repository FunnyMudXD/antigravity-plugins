## Why

`codex-bridge` 已在 `v0.2.0` 与效率钩子阶段补齐了单任务可靠性（静默检测、结构化输出契约、规则双层透传、生命周期 Hook 自动通知与同步平滑转后台）。当需要把大型需求拆成多个子模块并行调研、并行审查或并行 `worktree` 实现时，现有单任务原语存在四个明确缺口：
1. 任务缺少分组与阶段元数据（`group_id`、`phase`），主模型与指挥台无法识别哪些任务属于同一批次编排；
2. `codex_job_status` 仅支持单 `job_id` 阻塞等待，`codex_job_cancel` 仅支持单任务终止，并发派发多个任务后主模型只能逐个轮询或逐个取消，无法「任一完成/停滞即唤醒（`any`）」或「整组收口（`all`）」与一键按组止损；
3. 「同一工作区禁止并发写」目前只停留在技能文档软约束，一旦在多任务或 `run_workflow` 扇出时漏传 `worktree: true`，多个 `workspace-write` 进程会同时改写同一目录，互相覆写文件并污染 Git 回滚快照；
4. `codex-worker` 子代理与 `codex-delegate` / `call-gpt` 技能尚未定义与 Antigravity `run_workflow` 联动的标准契约和选型分界线。

本提案在保持现有 `codex exec / review / resume` 稳定内核不变的前提下，为 `codex-bridge` 补齐轻量多任务并发原语、服务端并发写入硬防护，以及与 `run_workflow` 的标准编排融合（版本号升级至 `0.3.0`）。

## What Changes

- **向后兼容扩展并发分组与批量等待/取消原语（不新增 MCP 工具名）**：
  - `codex_exec`、`codex_review`、`codex_resume` 新增可选参数 `group_id` 与 `phase`（`codex_resume` 未传 `group_id` 时自动继承原任务 `group_id`）；`JobStore` 持久化 `groupId` / `phase` 并兼容旧版 `jobs.json`。
  - `codex_job_status` 新增可选参数 `job_ids`（数组）、`group_id` 与 `wait_mode`（`any` | `all`，默认 `any`），支持按组或按列表联合等待（任一终态/新停滞即唤醒，或全部终态/超时返回），并对本次命中的目标任务统一执行 Hook 自动 ACK。
  - `codex_job_cancel` 将 `job_id` 改为与 `job_ids` / `group_id` 三选一，支持按组或按列表批量终止运行中任务并返回逐条取消结果与汇总统计。
- **新增服务端同一工作区并发写入硬防护（Concurrent Write Guard）**：
  - 当同一归一化 `cwd` 上已有 `status === "running"` 的非 `worktree` 写任务（`sandbox === "workspace-write"` 且 `worktree !== true`）时，服务端默认拒绝新的非 `worktree` 写任务，并在错误消息中返回冲突的 `job_id` 以及三种解决建议（等待前序完成、开启 `worktree: true` 或改用 `read-only`）。
  - 保留 `allow_concurrent_write: true` 显式逃生参数；`read-only` 任务、`codex_review` 及 `worktree: true` 任务不受限制、允许自由并发。
- **升级 `codex-worker` 与技能文档，融合 `run_workflow` 编排范式**：
  - 升级 `agents/codex-worker.md`，明确接收并透传 `group_id`、`phase`、`worktree`、`schema_preset`、`conversation_id`，并按固定结构化字段回报执行结果，适配 `run_workflow` 的 `schema` 校验。
  - 在 `skills/codex-delegate/SKILL.md` 与 `skills/call-gpt/SKILL.md` 补充轻/重并发选型分界线，以及两类可直接复用的 `run_workflow` Python 编排模板（多视角只读并行调研/审查、多模块 `worktree: true` 并行实现 + 串行验收）。
- **指挥台最小增量联动（不动既有布局）**：
  - `app_get_dashboard_state` 透出 `groupId` / `phase` 字段；
  - `ui/src/app.ts` 仅在现有任务元信息徽章区域追加轻量的 `group` 与 `phase` 只读徽章，不重构既有布局与样式，并重新构建 `ui/dist/index.html`；
  - 插件版本升级至 `0.3.0`（`plugin.json`、`package.json`）。

## Capabilities

### New Capabilities
- `codex-concurrency-primitives`: 提供 `group_id` / `phase` 元数据持久化与继承、`codex_job_status` 多任务/按组联合等待（`any` / `all`）与批量自动 ACK、`codex_job_cancel` 按组/按列表批量终止，以及指挥台只读 `group` / `phase` 元信息徽章。
- `codex-concurrent-write-guard`: 提供基于归一化 `cwd` 的服务端并发写入硬防护，拦截非 `worktree` 的同目录并发写冲突并提供 `allow_concurrent_write: true` 显式逃生口。
- `codex-run-workflow-orchestration`: 定义 `codex-worker` 在 `run_workflow` 中的透传与结构化汇报契约，并在 `codex-delegate` / `call-gpt` 技能文档中补齐轻/重并发分界线与标准 Python 编排模板。

### Modified Capabilities
<!-- 不破坏既有 openspec/specs/ 下规格的原有需求 -->

## Impact

- **服务端核心**：`plugins/codex-bridge/server/job-store.mjs`、`plugins/codex-bridge/server/index.mjs`、`plugins/codex-bridge/server/codex-runner.mjs`（如需透传或摘要）
- **指挥台前端（最小增量）**：`plugins/codex-bridge/ui/src/app.ts`、`plugins/codex-bridge/ui/dist/index.html`（不改动既有布局与样式）
- **技能与子代理文档**：`plugins/codex-bridge/agents/codex-worker.md`、`plugins/codex-bridge/skills/codex-delegate/SKILL.md`、`plugins/codex-bridge/skills/call-gpt/SKILL.md`
- **版本与测试**：`plugins/codex-bridge/plugin.json`、`plugins/codex-bridge/package.json`、`plugins/codex-bridge/tests/mcp-server.test.mjs`、`plugins/codex-bridge/tests/hooks.test.mjs`
