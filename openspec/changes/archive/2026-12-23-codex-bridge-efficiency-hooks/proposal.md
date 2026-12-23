## Why

`codex-bridge` 已完成单任务可靠性、结构化输出契约、规则双层透传以及指挥台 5h/7d 额度条与窄栏状态条优化，但在日常高频使用中仍有四个明显效率与体验瓶颈：
1. 后台派发任务后，主模型在并行处理其他工作时缺乏自动提醒机制，容易遗忘收口或不得不阻塞空等；
2. 每次 `codex exec` / `codex review` 冷启动都会加载桌面端无关 MCP、插件与记忆模块，拉长响应耗时，且缺少按需开启的临时会话（`--ephemeral`）开关；
3. 未传 `background: true` 的同步调用在遇到复杂长任务时，容易直接撞上 MCP 客户端硬超时（120–180s）导致整次调用断联；
4. 指挥台监控页的时间线全量平铺明细在窄侧边栏下容易刷屏，且 `call-gpt` / `codex-delegate` 技能文档缺少串行写入红线、返工熔断上限、Plan Mode 只读边界与参数枚举对齐。

本提案在不改动现有 `codex exec / review` 内核（完全保留 `worktree`、`codex_job_rollback`、`--output-schema` 与规则透传稳定路径）的前提下，集中吸收 `codex-supervisor` 与 `antigravity-codex-mcp` 的高收益轻量设计，补齐后端效率闭环、指挥台时间线详略切换与技能 SOP 规范。

## What Changes

- **新增插件级生命周期 Hook 自动通知（`hooks.json` + `hooks/codex-bridge-hook.mjs`）**：
  - `PreInvocation` 钩子在工具轮次间隙快速读取本机持久化任务状态，当当前对话存在未读终态任务（`completed` / `failed`）或新触发的 `stalled` 告警时，注入精简固定模板提醒（绝不注入 Codex 自由文本，防止 Prompt Injection），并在同轮次内节流防刷屏；
  - 主模型调用 `codex_job_status(job_id)` 读取详情后自动标记已读（ACK）；
  - `Stop` 钩子在准备彻底停机时，若本对话仍有 `running` 后台任务则兜底提醒一次（单任务最多兜底一次）。
- **新增精简启动（`slimRuntime`）与临时会话（`ephemeral`）能力**：
  - 在 `config-store.mjs` 与 `codex_exec` / `codex_review` / `codex_resume` 中支持 `slim_runtime`（默认开启，通过 `-c` / `--disable` 屏蔽桌面端无关 MCP、插件与记忆读写，遇到不兼容 CLI 自动平滑回退普通模式，可全局与单次关闭）；
  - 支持 `ephemeral` 参数与全局开关（默认关闭，保留所有任务的 `codex_resume` 追问能力；开启时向 `codex exec` 透传 `--ephemeral` 避免污染桌面端历史）。
- **新增同步调用平滑转后台（`sync_wait_sec`）**：
  - 为 `codex_exec`、`codex_resume`、`codex_review` 增加 `sync_wait_sec` 参数与全局默认配置 `defaultSyncWaitSec`（默认 `90` 秒，允许范围 `0–150` 秒）；
  - 未传 `background: true` 时先同步等待最多 `sync_wait_sec` 秒，快任务一次直接返回最终结果；超时未完成时不中断子进程，平滑返回 `status: "running"`、`job_id` 与最新进度摘要，后续由 `codex_job_status` 与 Hook 自动提醒接管。
- **补齐指挥台前端配套与时间线三档详略切换**：
  - 在「设置」页补齐 `slimRuntime`、`ephemeral`、`defaultSyncWaitSec` 与 `enableHooks` 开关，在任务详情补齐对应状态徽章（如 `slim`、`ephemeral`、`同步转后台`）；
  - 在监控页时间线顶部新增「简洁 / 默认 / 详细」三档详略切换，解决窄侧边栏长任务日志刷屏问题（不改动已完成的 5h/7d 额度卡片与顶部状态条）。
- **升级 `call-gpt` / `codex-delegate` / `codex-worker` 技能文档与收敛重复**：
  - 补充串行工作区写入红线、最多 2 轮 `codex_resume` 返工熔断、Plan Mode 只读边界、结构化四要素 Task Brief、模型与推理等级透明汇报、多工作区 `cwd` 显式核对与不可信输出防护；
  - 对齐 `reasoning_effort` 参数枚举与服务端实际校验逻辑，同步新参数（`slim_runtime` / `ephemeral` / `sync_wait_sec`）与 Hook 通知处理流程，并收敛插件内重复技能说明。

## Capabilities

### New Capabilities
- `codex-lifecycle-hooks`: 提供基于 `PreInvocation` 与 `Stop` 的零依赖生命周期提醒、固定模板防注入输出、读取自动 ACK 与停机前兜底提醒能力。
- `codex-slim-runtime`: 提供默认开启且带自动回退的 `slim_runtime` 精简启动参数透传，以及默认关闭、按需开启的 `--ephemeral` 临时会话能力。
- `codex-sync-auto-handoff`: 提供同步调用软等待上限（默认 90 秒）及超时无损转后台 `job_id` 的平滑交接机制。
- `codex-console-timeline-verbosity`: 在指挥台设置页与任务详情透出本轮新增配置与状态徽章，并在监控页时间线提供「简洁 / 默认 / 详细」三档详略切换。
- `codex-skill-sop-hardening`: 强化 `call-gpt` / `codex-delegate` / `codex-worker` 协同规范、消除参数漂移并收敛重复技能定义。

### Modified Capabilities
<!-- 不修改既有 openspec/specs/ 下规格的原有需求 -->

## Impact

- **插件根与钩子**：`plugins/codex-bridge/hooks.json`（新增）、`plugins/codex-bridge/hooks/codex-bridge-hook.mjs`（新增）
- **服务端核心**：`plugins/codex-bridge/server/config-store.mjs`、`plugins/codex-bridge/server/job-store.mjs`、`plugins/codex-bridge/server/codex-runner.mjs`、`plugins/codex-bridge/server/index.mjs`
- **指挥台前端**：`plugins/codex-bridge/ui/src/app.ts`、`plugins/codex-bridge/ui/src/styles.css`、`plugins/codex-bridge/ui/dist/index.html`
- **技能与子代理文档**：`plugins/codex-bridge/skills/call-gpt/SKILL.md`、`plugins/codex-bridge/skills/codex-delegate/SKILL.md`、`plugins/codex-bridge/agents/codex-worker.md`
- **自动化测试**：`plugins/codex-bridge/tests/mcp-server.test.mjs`、`plugins/codex-bridge/tests/hooks.test.mjs`（新增）
