## Why

对比 Antigravity 原生编排体系（Subagents、`run_workflow`、`/swarm`）后，我们确立了 `codex-bridge` 的**互补定位**：不在 MCP 插件内重复构建重型多 Agent 编排引擎，而是将 `codex-bridge` 打磨为高可靠、可观测、可结构化验收的 GPT 执行底座，把复杂的多分支 DAG 与事件驱动唤醒交给 Antigravity 原生能力协同完成。

当前 `v0.1.0` 在日常高频使用中存在三个最突出的单任务痛点：第一，子进程只有固定硬超时（`timeout_sec`），一旦在交互提示或命令上静默卡死，主模型和用户只能干等数分钟；第二，`codex_exec` / `codex_review` 仅返回自由文本，既不便于下游结构化验收，也只能靠提示词事后人工兜底“只说不做”的写码空跑；第三，每次派发或 `codex_resume` 返工都要求主模型额外再调一次 `open_codex_console` 同步侧边栏，增加了无谓的调用轮次和心智负担。

为了以可控节奏演进，我们规划了三阶段路线图：
- **`v0.2.0`（本提案范围）**：单任务可靠性与输出契约底座（静默卡死检测、结构化输出契约与防空跑、指挥台自动追踪本对话新任务）。
- **`v0.3.0`（后续提案）**：轻量多任务并发原语（`group_id`、`phase`、`codex_job_status` 的 `job_ids` 联合等待、按组取消）以及与 Antigravity 原生 `run_workflow` 的编排模板融合。
- **`v0.4.0`（后续提案）**：指挥台按 `threadId` / `groupId` 聚合的会话链路视图、结构化审查卡片渲染，以及结合配额监控的可控降级切模机制。

本提案聚焦落地 `v0.2.0`，为后续并发编排和链路可视化奠定干净的数据结构与协议基础。

## What Changes

- **新增静默卡死检测（Stall Detection）**：
  - 在任务记录中持续维护最近一次有效事件时间 `lastEventAt` 及停滞状态 `stalled` / `stallCount`。
  - 为 `codex_exec`、`codex_resume`、`codex_review` 及插件默认配置新增 `idle_timeout_sec`（默认 `90`，设为 `0` 关闭）与 `auto_cancel_on_stall`（默认 `false`）。
  - 触发静默超时时默认采用**软告警 + 提前唤醒**：向任务时间线写入 `stall` 警告事件并立即唤醒阻塞中的 `codex_job_status`（返回 `stalled: true`、`idleSec` 与最后一条事件摘要），由主模型或用户决定继续等待还是取消；仅当显式开启 `auto_cancel_on_stall: true` 时才自动终止子进程树。
- **新增按需结构化输出契约（`output_schema`）与默认防“空跑”检测**：
  - 新增内置命名契约注册表，提供 `code-change`、`review-findings`、`research-brief` 三套常用 JSON Schema。
  - 为 `codex_exec` 与 `codex_review` 新增可选参数 `output_schema`（自定义 Schema）和 `schema_preset`（内置命名契约），并在任务预设中支持绑定默认 `schemaPreset`；未传时默认保持自由文本输出，完全向后兼容 `v0.1.0`。
  - 服务端探测本机 `codex-cli` 是否支持 `--output-schema`：支持时直接透传临时 Schema 文件，不支持时自动回退为在 Prompt 末尾附加 JSON 格式约束并做宽松提取；解析成功后写入 `job.structuredResult`，解析失败时保留原始 `lastMessage` 并附带 `schemaError` 警告。
  - 对 `workspace-write` 且正常结束的任务，若真实改动文件列表 `changedFiles` 为空，服务端默认标记 `noChangesWarning: true`，并在文本摘要中给出使用 `threadId` 调用 `codex_resume` 要求直接落盘的明确提示。
- **新增指挥台自动追踪本对话新任务与技能 SOP 精简**：
  - 前端指挥台在已绑定 `conversation_id` 的监控模式下，轮询发现当前对话新产生 `running` 任务时，若用户未主动锁定查看其他历史任务，则自动切换聚焦到该新任务。
  - 精简 `call-gpt`、`codex-delegate` 与 `codex-worker` 文档及后台启动提示文案，改为仅首次需要打开面板，后续返工不再强制每轮重复调用 `open_codex_console`。
- **Non-Goals（明确不包含在 `v0.2.0`）**：
  - 不包含 `group_id` / `phase` / `job_ids` 联合等待和 `run_workflow` 编排模板（归属 `v0.3.0`）。
  - 不包含前端会话链路折叠视图、结构化审查问题筛选卡片和配额驱动的降级切模（归属 `v0.4.0`）。

## Capabilities

### New Capabilities
- `codex-stall-detection`: 基于事件流心跳检测运行中 Codex 子进程的静默停滞，支持软告警提前唤醒 `waitForJob` 以及可选的自动终止开关。
- `codex-output-contracts`: 支持按需指定自定义或内置 JSON Schema 约束 Codex 输出并做 CLI 兼容回退解析，同时对写码任务默认开启改动为空的“防空跑”警告标记。
- `codex-console-auto-track`: 指挥台在绑定对话上下文时自动追踪并聚焦本对话新启动的运行中任务（兼顾用户手动查看历史时的防抢焦点保护），减少主模型重复调用 `open_codex_console`。

### Modified Capabilities

## Impact

- **新增模块**：
  - `plugins/codex-bridge/server/schema-presets.mjs`：内置结构化输出契约定义、Schema 校验与宽松 JSON 提取工具。
- **后端核心改造**：
  - `plugins/codex-bridge/server/config-store.mjs`：新增 `defaultIdleTimeoutSec`、`autoCancelOnStall` 及预设 `schemaPreset` 字段，兼容旧版 `config.json`。
  - `plugins/codex-bridge/server/job-store.mjs`：新增 `lastEventAt`、`stalled`、`stallCount`、`schemaPreset`、`structuredResult`、`schemaError`、`noChangesWarning` 字段与 `notifyStall` 提前唤醒通道，兼容旧版 `jobs.json`。
  - `plugins/codex-bridge/server/codex-runner.mjs`：实现静默超时计时与心跳重置、`--output-schema` 能力探测与临时文件清理、Prompt 回退解析及写码空改动标记。
  - `plugins/codex-bridge/server/index.mjs`：扩展 MCP 工具参数定义与 `formatJobTextSummary` 摘要输出。
- **前端与文档改造**：
  - `plugins/codex-bridge/ui/src/app.ts`：实现同对话新运行中任务自动聚焦与用户手动选定防抢焦点逻辑，并轻量展示 `stalled`、`noChangesWarning` 与 `structuredResult` 状态。
  - `plugins/codex-bridge/skills/call-gpt/SKILL.md`、`plugins/codex-bridge/skills/codex-delegate/SKILL.md`、`plugins/codex-bridge/agents/codex-worker.md`：更新派单与监控 SOP。
  - `plugins/codex-bridge/tests/mcp-server.test.mjs`：补齐三大能力的自动化测试。
  - `plugins/codex-bridge/plugin.json`、`plugins/codex-bridge/package.json`：版本号升级至 `0.2.0`。
