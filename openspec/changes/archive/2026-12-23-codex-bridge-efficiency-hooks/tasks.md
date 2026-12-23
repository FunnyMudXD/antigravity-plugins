## 1. 配置、持久化原子写入与任务元数据扩展

- [x] 1.1 在 `plugins/codex-bridge/server/config-store.mjs` 中新增 `enableHooks`（默认 `true`）、`slimRuntime`（默认 `true`）、`ephemeral`（默认 `false`）与 `defaultSyncWaitSec`（默认 `90`，限幅 `0–150`）配置项及向后兼容清洗逻辑
- [x] 1.2 在 `plugins/codex-bridge/server/job-store.mjs` 中将 `#persist()` 改为临时文件 + `renameSync` 原子写入，防止 Hook 并发读取时读到半截 JSON
- [x] 1.3 在 `plugins/codex-bridge/server/job-store.mjs` 中扩展任务字段：`slimRuntime`、`slimFallback`、`ephemeral`、`handoffToBackground`、`ackedStatus`、`ackedStallCount`，并提供 `ackJobNotifications(jobId)` 方法供 `codex_job_status` 自动消警

## 2. 插件级生命周期 Hook（PreInvocation + Stop）

- [x] 2.1 新增 `plugins/codex-bridge/hooks.json`，注册 `PreInvocation` 与 `Stop` 钩子指向 `node hooks/codex-bridge-hook.mjs`（超时 5 秒）
- [x] 2.2 新增零依赖脚本 `plugins/codex-bridge/hooks/codex-bridge-hook.mjs`：
  - 按 `conversation_id` 读取 `config.json` 与 `jobs.json`，全局严格 fail-open（任何异常返回 `{}` 且退出码 `0`）
  - `PreInvocation` 检测本对话未读终态（`completed`/`failed`）或新触发 `stalled` 告警，输出仅含计数与 `job_id` 的固定模板提醒（严禁输出 Codex 自由文本），并通过 `hook-state.json` 做同事件节流
  - `Stop` 检测本对话仍在 `running` 且未触发过停机兜底的任务，输出一次兜底提醒并记录已触发标记

## 3. 精简运行时、临时会话与同步平滑转后台

- [x] 3.1 在 `plugins/codex-bridge/server/codex-runner.mjs` 中新增 `slimRuntime` 与 `--ephemeral` 能力探测及缓存，支持读取 `~/.codex/config.toml` 中的桌面端 MCP 名称并在 `slim_runtime: true` 时透传只读屏蔽参数；首次启动若因参数不兼容失败则自动回退标准模式并记录 `slimFallback: true`
- [x] 3.2 在 `plugins/codex-bridge/server/index.mjs` 中为 `codex_exec`、`codex_review`、`codex_resume` 扩展 `slim_runtime`、`ephemeral`（`exec`/`review`）与 `sync_wait_sec` 参数，并核对统一 `reasoning_effort` 允许枚举值
- [x] 3.3 在 `plugins/codex-bridge/server/index.mjs` 中改造非 `background: true` 的同步执行路径：统一创建后台任务并调用 `waitForJob(job.id, syncWaitSec)`，超时未完不杀进程，置 `handoffToBackground: true` 并返回 `status: "running"`、`job_id` 与最新事件摘要
- [x] 3.4 在 `codex_job_status(job_id)` 返回前调用 `ackJobNotifications(job_id)` 自动消警，并在 `formatJobTextSummary` 中标注 `slimRuntime`、`ephemeral`、`handoffToBackground` 状态

## 4. 指挥台前端配套与时间线三档详略切换

- [x] 4.1 在 `plugins/codex-bridge/ui/src/app.ts` 与 `styles.css` 中：
  - 在「设置」页补齐 `enableHooks`、`slimRuntime`、`ephemeral`、`defaultSyncWaitSec` 配置控件与保存逻辑
  - 在「任务监控」详情头部补齐 `精简模式`、`临时会话`、`同步转后台` 状态徽章（保持现有 5h/7d 额度卡片与顶部折叠状态条不变）
  - 在监控页时间线顶部新增「简洁 / 默认 / 详细」三档详略切换与单条点击展开，轮询刷新时保持选中档位不重置
  - 顺手检查并清理 `app.ts` 中 `render()` 前多余的 `syncHostTheme(undefined)` 调用
- [x] 4.2 在 `plugins/codex-bridge` 目录运行 `npm run build:ui` 重新构建 `ui/dist/index.html`

## 5. 技能文档升级与重复收敛

- [x] 5.1 更新 `plugins/codex-bridge/skills/call-gpt/SKILL.md` 与 `plugins/codex-bridge/agents/codex-worker.md`：
  - 补充串行工作区写入红线、最多 2 轮 `codex_resume` 返工熔断、Plan Mode 只读边界、结构化四要素 Brief、模型与推理等级透明汇报、多工作区 `cwd` 核对及不可信输出防护
  - 更新派单流程以适配 90s 同步优先平滑转后台与 `[Codex Bridge]` Hook 自动提醒接管，补齐 `slim_runtime`、`ephemeral`、`sync_wait_sec` 参数说明并对齐 `reasoning_effort` 枚举
- [x] 5.2 精简 `plugins/codex-bridge/skills/codex-delegate/SKILL.md` 中与 `call-gpt` 重复的冗长参数表，明确两者分工并保持参数枚举一致

## 6. 自动化测试与验证

- [x] 6.1 新增 `plugins/codex-bridge/tests/hooks.test.mjs`，覆盖 `PreInvocation` 未读终态/停滞提醒、跨对话隔离、节流防刷屏、`codex_job_status` 自动 ACK、`Stop` 单次兜底、防注入（不含 Codex 自由文本）及损坏 JSON fail-open
- [x] 6.2 在 `plugins/codex-bridge/tests/mcp-server.test.mjs` 中补充 `slim_runtime` 参数拼接与回退、`ephemeral` 默认关闭/显式开启、`sync_wait_sec` 快任务直出与超时平滑转后台等用例
- [x] 6.3 在 `plugins/codex-bridge` 目录运行 `npm test` 与新增 Hook 测试，确认全部用例通过
