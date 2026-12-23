## Context

`codex-bridge` 当前采用「Node.js 零外部依赖 MCP Server + SEP-1865 MCP App 指挥台 + `codex exec` / `codex review` 子进程」架构，任务状态持久化在 `${PLUGIN_DATA}/jobs.json`（默认 `~/.gemini/config/plugin-data/codex-bridge/jobs.json`），配置持久化在 `${PLUGIN_DATA}/config.json`。指挥台前端刚完成了 5 小时/7 天周用量卡片与窄栏折叠状态条优化。

本次升级旨在不改动 `codex exec / review` 执行内核、不破坏 `worktree` / `codex_job_rollback` / `--output-schema` / 规则双层透传的前提下，吸收 `codex-supervisor` 与 `antigravity-codex-mcp` 的高收益轻量设计。

## Goals / Non-Goals

**Goals:**
- 新增零依赖的插件级生命周期 Hook（`PreInvocation` + `Stop`），实现“派活后可并行干活、终态/停滞自动提醒、读取即消警、停机前兜底一次”。
- 新增 `slimRuntime`（默认开启、旧版 CLI 自动回退）与 `ephemeral`（默认关闭、按需开启）能力，缩短冷启动耗时并支持临时会话隔离。
- 新增同步调用软等待上限（`sync_wait_sec`，默认 90s，范围 0–150s），避免长耗时同步调用撞上 MCP 客户端硬超时。
- 在指挥台设置页透出新配置、在任务详情透出运行徽章，并为监控页时间线增加「简洁 / 默认 / 详细」三档详略切换。
- 强化 `call-gpt` / `codex-delegate` / `codex-worker` 技能 SOP，对齐 `reasoning_effort` 枚举并收敛重复技能定义。

**Non-Goals:**
- 不在本提案中将底层执行引擎切换为常驻 `codex app-server --stdio`（`turn/steer`、`fork`、审批接管留待后续独立引擎升级提案评估）。
- 不引入第三方多模型 API 网关（如 DeepSeek / OpenRouter 接入）。
- 不改动指挥台已完成的 5h/7d 额度卡片与顶部折叠状态条布局。

## Decisions

### 1. Hook 状态读取采用「直读 `jobs.json` + 轻量 Hook 游标文件」，不另起 HTTP 守护进程
- **方案**：`hooks/codex-bridge-hook.mjs` 直接读取 `${PLUGIN_DATA}/jobs.json` 与 `config.json`（通过环境变量或默认 `~/.gemini/config/plugin-data/codex-bridge/` 定位），并在同目录维护一个轻量的 `hook-state.json` 记录各 `conversation_id` 的节流时间戳与已触发 `Stop` 兜底的 `job_id` 集合；`JobStore` 在 `codex_job_status(job_id)` 读取时写入 `ackedStatus` / `ackedStallCount` 完成自动消警。
- **对比备选**：像 `codex-supervisor` 那样常驻本地 HTTP daemon 处理 `/hook/poll`。由于 `codex-bridge` 已经有 MCP Server 维护 `jobs.json`，另起 HTTP daemon 会增加进程生命周期与端口鉴权复杂度，直读文件 + fail-open（全程 < 20ms）最轻、最稳。
- **安全边界**：Hook 仅输出固定中文模板 + 非负整数计数 + 校验通过的 `job_id`，严禁拼入任何 Codex 回复正文或命令输出，杜绝 Prompt Injection 提权。

### 2. `slimRuntime` 通过能力探测 + `-c` / `--disable` 透传，失败平滑回退
- **方案**：复用 `codex-runner.mjs` 现有的子命令能力探测缓存模式（类似 `detectOutputSchemaSupport`），探测 `--disable` 支持度，并解析本机 `~/.codex/config.toml` 中已配置的 `mcp_servers` 名称，仅在 `slim_runtime: true` 时附加 `-c model_verbosity=low`、`-c memories.generate_memories=false`、`-c memories.use_memories=false`、`--disable memories`、`--disable plugins` 以及禁用桌面端外部 MCP 的 `-c` 覆写。若首次启动因参数不兼容返回非零且 stderr 提示未知参数，自动标记回退缓存并以标准参数重试一次。
- **默认值选择**：`slimRuntime` 默认 `true`（子代理场景几乎不需要 Codex 嵌套调用桌面端 MCP，提速收益大且可随时关闭）；`ephemeral` 默认 `false`（因为 `--ephemeral` 不落盘会话文件会导致 `codex_resume` 失效，默认关闭可避免追问踩坑）。

### 3. 同步调用平滑转后台统一复用 `JobStore.waitForJob`
- **方案**：即使 `background` 未传或为 `false`，服务端也统一先以异步任务创建 `job` 并启动子进程，再调用 `waitForJob(job.id, syncWaitSec)` 阻塞等待最多 `sync_wait_sec` 秒（默认 `90`，范围 `0–150`）。若在时限内结束，返回完整终态摘要；若超时仍在运行（或提前触发 `stalled`），不终止子进程，置 `handoffToBackground: true` 并立即返回 `status: "running"`、`job_id` 与最新事件摘要。
- **收益**：消除同步/异步两套分支的差异，确保所有任务天然受 `JobStore`、指挥台自动追踪与 Hook 兜底保护。

### 4. 指挥台时间线详略切换采用纯前端视图状态过滤
- **方案**：在 `ui/src/app.ts` 的 `state` 中增加 `timelineVerbosity: 'concise' | 'default' | 'detailed'`（默认 `'default'`），以及按单条事件 ID 展开的局部集合 `expandedTimelineKeys`；轮询刷新只更新数据不重置 `timelineVerbosity` 与展开集合。
- **收益**：相比 `document.body` 悬浮详情卡，三档切换在窄侧边栏（`aux_pane`）和定时轮询场景下零定位错乱、零闪烁、无越界遮挡风险。

### 5. 技能文档与服务端 `reasoning_effort` 枚举统一核对
- **方案**：先核对 `codex-runner.mjs`、`index.mjs` 与本机 `codex-cli` 实际支持的 `reasoning_effort` 值，使服务端白名单、`inputSchema`、`call-gpt/SKILL.md`、`codex-delegate/SKILL.md` 与 `codex-worker.md` 保持单一事实来源；同时精简 `codex-delegate/SKILL.md` 中与 `call-gpt` 重复的冗长参数表。

## Risks / Trade-offs

- **[Risk] `jobs.json` 并发读写导致 Hook 偶发读取到半截 JSON** → Mitigation：服务端 `JobStore.#persist()` 改用临时文件 + `fs.renameSync` 原子写入；Hook 侧严格 `try/catch` 并在解析失败时 fail-open 返回 `{}`。
- **[Risk] 用户在 `~/.codex/config.toml` 中配置了专属 MCP 且希望 Codex 使用，但被 `slimRuntime` 默认屏蔽** → Mitigation：任务详情徽章明确标注 `精简模式`，同时提供设置页一键关闭和单次工具参数 `slim_runtime: false` 覆盖，并在 `call-gpt` 技能文档中说明。
- **[Risk] `Stop` 钩子在不同版本 Antigravity 客户端上的字段格式可能存在差异** → Mitigation：Hook 脚本兼容缺省字段，仅在识别到正常停机信号且存在未兜底的本对话 `running` 任务时提醒一次，单任务最多触发一次并立刻记录，绝不造成停机遇阻死循环。
- **[Risk] 当前工作区 `ui/src/app.ts` 存在未提交改动及多处 `render()` 前重复调用 `syncHostTheme(undefined)`** → Mitigation：前端改动基于用户当前最新工作区代码增量修改，避免大面积重构，同时顺手清理多余的 `syncHostTheme(undefined)` 调用。
