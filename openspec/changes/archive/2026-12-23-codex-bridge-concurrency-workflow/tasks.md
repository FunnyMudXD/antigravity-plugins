## 1. 任务存储与并发原语底座（JobStore）

- [x] 1.1 在 `plugins/codex-bridge/server/job-store.mjs` 中为任务模型新增 `groupId` 与 `phase` 字段（含 `#normalizeJobFields` 旧数据向后兼容与 `createJob` 初始化）。
- [x] 1.2 在 `JobStore` 中实现 `listJobsByGroup(groupId, limit)`、`findConflictingWriteJob(cwd)` 与单次落盘的批量消警方法 `ackJobsNotifications(jobIds)`。
- [x] 1.3 在 `JobStore` 中实现 `waitForJobs(jobIds, waitSec, waitMode)`，支持 `any`（仅监听开始等待时为 `running` 的任务，防止先完成任务导致空转）与 `all` 模式，并确保异常或超时时完整清理全部 waiter 与 timer。
- [x] 1.4 在 `JobStore` 中实现 `cancelJobs(jobIds)`，仅终止运行中子进程树并跳过非运行中任务，返回逐条结果与汇总计数。

## 2. MCP 工具扩展与并发写入硬防护（Server）

- [x] 2.1 在 `plugins/codex-bridge/server/index.mjs` 中为 `codex_exec`、`codex_review`、`codex_resume` 补充 `group_id`、`phase` 参数（并为 `codex_exec`、`codex_resume` 补充 `allow_concurrent_write` 参数）；`codex_resume` 未传 `group_id` 时自动继承原任务 `groupId`。
- [x] 2.2 在 `dispatchTask` 启动子进程前加入并发写入硬防护：同归一化 `cwd` 存在运行中的非 `worktree` `workspace-write` 任务且未显式传 `allow_concurrent_write: true` 时，返回 `isError: true` 与 `CONCURRENT_WRITE_CONFLICT` 冲突指引；放行 `read-only`、`codex_review` 与 `worktree: true`。
- [x] 2.3 扩展 `codex_job_status` 支持 `job_ids`、`group_id` 与 `wait_mode`（`any` | `all`，默认 `any`），调用 `waitForJobs` 并批量执行 `ackJobsNotifications`，保持既有单 `job_id` 与无参列表行为 100% 向后兼容。
- [x] 2.4 扩展 `codex_job_cancel` 支持 `job_id` / `job_ids` / `group_id` 三选一批量终止并返回结构化汇总结果，保持单 `job_id` 兼容。
- [x] 2.5 确认 `app_get_dashboard_state` 透出 `groupId` 与 `phase` 字段，并将 `plugins/codex-bridge/plugin.json` 与 `plugins/codex-bridge/package.json` 版本号升级至 `0.3.0`。

## 3. 指挥台最小增量徽章与技能/子代理编排融合

- [x] 3.1 在 `plugins/codex-bridge/ui/src/app.ts` 现有任务元信息徽章区域仅追加只读 `group` 与 `phase` 徽章（严禁修改 `ui/src/styles.css`、`ui/src/template.html` 或既有布局与交互逻辑），并运行 `npm run build:ui` 重新生成 `ui/dist/index.html`。
- [x] 3.2 升级 `plugins/codex-bridge/agents/codex-worker.md`，明确 `group_id` / `phase` / `worktree` / `schema_preset` 透传、冲突不盲目绕过原则与 `run_workflow` 结构化回报格式。
- [x] 3.3 更新 `plugins/codex-bridge/skills/codex-delegate/SKILL.md` 与 `plugins/codex-bridge/skills/call-gpt/SKILL.md`，对齐新参数速查表、轻/重并发选型分界线及两类标准 `run_workflow` Python 编排模板。

## 4. 自动化测试与回归验收

- [x] 4.1 在 `plugins/codex-bridge/tests/mcp-server.test.mjs` 新增测试：验证 `group_id` / `phase` 持久化与 `codex_resume` 继承、`codex_job_status` 按 `group_id` / `job_ids` 的 `any`（含防空转）与 `all` 联合等待、`codex_job_cancel` 按组批量终止。
- [x] 4.2 在 `plugins/codex-bridge/tests/mcp-server.test.mjs` 新增测试：验证同一归一化 `cwd` 的非 `worktree` 并发写拦截（`CONCURRENT_WRITE_CONFLICT`）、`allow_concurrent_write: true` 逃生口，以及 `read-only` / `worktree: true` / `codex_review` 自由并发。
- [x] 4.3 在 `plugins/codex-bridge/tests/hooks.test.mjs` 新增测试：验证通过 `codex_job_status(group_id / job_ids)` 批量读取后统一消警（ACK），后续 `PreInvocation` Hook 不再重复提醒。
- [x] 4.4 在 `plugins/codex-bridge` 运行 `npm run build:ui` 与 `npm test`，确保全量测试 100% 通过。
