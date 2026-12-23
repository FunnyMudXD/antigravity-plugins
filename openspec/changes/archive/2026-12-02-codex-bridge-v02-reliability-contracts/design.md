## Context

`codex-bridge` 当前版本为 `v0.1.0`，由 `server/index.mjs`（MCP 工具入口与摘要生成）、`server/codex-runner.mjs`（`codex-cli` 子进程调度、JSONL 流解析与 Git 快照回滚）、`server/job-store.mjs`（内存状态表 + `jobs.json` 持久化 + `waitForJob` 长等待）、`server/config-store.mjs`（`config.json` 与内置预设）以及 `ui/src/app.ts`（MCP App 单文件前端）组成。

在确立与 Antigravity 原生编排器（`run_workflow`、Subagents）“互补定位”的三阶段路线图（`v0.2.0` → `v0.3.0` → `v0.4.0`）后，本设计文档定义 `v0.2.0` 的跨模块技术实现方案，核心目标是补齐单任务可靠性与结构化输出契约，同时为 `v0.3.0` 的 `group_id` / `phase` 与 `v0.4.0` 的会话链路可视化留出干净的数据扩展边界。

```
┌─────────────────────────── Antigravity 主模型 / codex-worker ───────────────────────────┐
│  1. 首轮按需 open_codex_console(conversation_id)                                         │
│  2. codex_exec / codex_review(..., schema_preset / output_schema, idle_timeout_sec)    │
│  3. codex_job_status(job_id, wait_sec: 90) ──▶ 终态返回 或 Stall 提前唤醒                 │
└────────────────────────────────────────┬────────────────────────────────────────────────┘
                                         │ MCP stdio
                                         ▼
┌─────────────────────────────── codex-bridge Server (v0.2.0) ────────────────────────────┐
│  index.mjs ──▶ schema-presets.mjs (解析契约 / 宽松提取 / 预设绑定)                       │
│     │                                                                                   │
│     ▼                                                                                   │
│  codex-runner.mjs                                                                       │
│     ├── 能力探测缓存: codex exec --help 是否支持 --output-schema (否则 Prompt 回退)      │
│     ├── Stall Timer: 周期检查 now - lastEventAt > idleTimeoutSec                        │
│     │      ├── autoCancelOnStall=false ──▶ appendEvent('stall') + jobStore.notifyStall │
│     │      └── autoCancelOnStall=true  ──▶ taskkill/SIGTERM + finishJob('failed')       │
│     └── 结束阶段: 解析 structuredResult / 失败记 schemaError / 写码空改动标 noChangesWarning│
│                                                                                         │
│  job-store.mjs: waiters(终态+stall唤醒) + jobs.json 向后兼容字段兜底                      │
└────────────────────────────────────────┬────────────────────────────────────────────────┘
                                         │ 定时轮询 app_get_dashboard_state
                                         ▼
┌───────────────────────────────── ui/src/app.ts (MCP App) ───────────────────────────────┐
│  同 conversationId 出现未见过的新 running 任务 ──▶ 自动切换 selectedJobId（不抢手动锁定）│
│  展示 stalled 徽章 / noChangesWarning 返工提醒 / structuredResult 摘要区                 │
└─────────────────────────────────────────────────────────────────────────────────────────┘
```

## Goals / Non-Goals

**Goals:**
- 为运行中任务建立事件心跳（`lastEventAt`）与可配置的静默卡死检测（默认 90s 软告警提前唤醒 `waitForJob`）。
- 提供按需启用的结构化输出契约（自定义 `output_schema` + 内置命名契约 `code-change` / `review-findings` / `research-brief` + 预设绑定）和默认开启的写码防“空跑”警告（`noChangesWarning`）。
- 在未知旧版或无 `--output-schema` 能力的 `codex-cli` 上提供平滑的 Prompt 约束与 JSON 宽松提取回退。
- 让已绑定 `conversation_id` 的指挥台自动追踪本对话新产生的 `running` 任务，减少主模型无效的工具调用轮次。
- 保证 `config.json` 与 `jobs.json` 对 `v0.1.0` 数据的零破坏向后兼容。

**Non-Goals:**
- 不实现 `group_id`、`phase`、`job_ids` 联合长等待和 `run_workflow` 编排模板（留待 `v0.3.0`）。
- 不实现前端会话链路折叠视图、结构化问题筛选卡片与配额驱动切模（留待 `v0.4.0`）。

## Decisions

### 1. 静默检测与 `waitForJob` 提前唤醒通道设计
- **方案选择**：在 `JobStore` 中为 `waitForJob(jobId, waitSec)` 增加可被 `notifyStall(jobId)` 唤醒的机制（复用或扩展 `waiters` 通知，当发生新 `stall` 时唤醒当前阻塞等待），而不是把 `idle_timeout_sec` 硬写成杀进程逻辑。
- **理由**：高推理强度（`high`）或编译测试命令偶发超过一分钟没有输出并不代表真的卡死，直接杀进程误伤率高；把停滞信号第一时间交给主模型决策，再结合可选的 `auto_cancel_on_stall: true` 兼顾无人值守场景，最为稳妥。
- **实现要点**：
  - `codex-runner.mjs` 在创建任务后维护一个周期定时器（例如每 5 秒检查一次，若 `idleTimeoutSec > 0` 则比较 `Date.now() - lastActivityMs`），进程退出时务必 `clearInterval`。
  - 使用本地布尔标记 `stallNotifiedInCurrentSilence`：触发一次软告警后置为 `true`，直到下次 `stdout`/`stderr` 收到有效数据时复位为 `false` 并同步清除 `job.stalled = false`。这样既不会在停滞期间每秒刷屏，也能在“恢复后再次卡死”时继续生效。
  - 当 `waitForJob` 因 `notifyStall` 返回时，返回当前带有 `stalled: true`、`idleSec` 及最近事件快照的 `job` 对象；`formatJobTextSummary` 显式输出停滞提醒，建议主模型评估是否继续等待或调用 `codex_job_cancel`。

### 2. `--output-schema` 能力探测与 Prompt 回退策略
- **方案选择**：新增独立模块 `server/schema-presets.mjs` 统一管理内置契约与 Schema 校验/提取；在 `codex-runner.mjs` 中懒加载执行一次 `codex exec --help`（内存缓存探测结果），判断本机 `codex-cli` 是否支持 `--output-schema` 参数。
- **备选方案与取舍**：直接假设所有 `codex-cli` 都支持 `--output-schema` 风险太高，旧版 CLI 会因未知参数直接报错退出；每次执行前都跑一次 `--help` 又太浪费时间，因此采用“进程生命周期内探测并缓存一次”的折中方案。
- **实现要点**：
  - 支持 `--output-schema` 时：将有效 JSON Schema 写入 `os.tmpdir()/codex-bridge-schema-<hex>.json`，传入 `['--output-schema', schemaFile]`，并在任务 `close`/`error` 清理阶段删除临时文件。
  - 不支持 `--output-schema` 时：在 `finalPrompt` 末尾追加清晰的 JSON 输出约束段落（内含格式化后的 JSON Schema 与“仅输出合法 JSON，不要附带无关解释”约束）。
  - 提取逻辑：任务结束后先尝试 `JSON.parse(lastMessage)`；若失败，尝试从 Markdown ```json ... ``` 代码块中提取并解析；仍失败则将错误摘要写入 `job.schemaError`，保留完整 `lastMessage` 原样返回。
  - 对 `codex_review` 场景：在执行 `codex review` 时一并检测 `codex review --help` 是否支持 `--output-schema`（通常 `codex review` 子命令可能不支持该 flag），若不支持则同样走 Prompt 约束 + 宽松 JSON 提取路径，确保行为一致可靠。

### 3. `JobStore` 与 `ConfigStore` 数据模型演进与兼容性
- **`ConfigStore` 新增字段**：
  - `defaultIdleTimeoutSec`: 默认 `90`（`0` 表示关闭，正数限幅 `[15, 1800]`）。
  - `autoCancelOnStall`: 默认 `false`。
  - `Preset.schemaPreset`: 默认 `''`；同时对内置预设 `adversarial-review` 可保持默认为空或允许用户在面板配置，确保 `v0.2.0` 默认行为不破坏现有纯文本习惯（注：若用户/预设显式指定 `schemaPreset` 则立即生效）。
- **`JobStore` 新增字段**（并在 `getJob()` 中做向后兼容兜底）：
  - `idleTimeoutSec`: 本次任务生效的静默超时阈值。
  - `lastEventAt`: ISO 时间戳（创建时等于 `createdAt`，每次有效输出刷新）。
  - `stalled`: boolean（默认 `false`）。
  - `stallCount`: number（默认 `0`）。
  - `schemaPreset`: string（默认 `''`）。
  - `structuredResult`: object | array | null（默认 `null`）。
  - `schemaError`: string（默认 `''`）。
  - `noChangesWarning`: boolean（默认 `false`）。
- **为 `v0.3.0` / `v0.4.0` 预留的边界**：上述字段均为扁平可选字段，后续版本直接追加 `groupId`、`phase`、`recoveryHint` 即可，不会与 `v0.2.0` 的 Schema 产生命名冲突。

### 4. 前端自动追踪与防抢焦点状态机
- **方案选择**：在 `ui/src/app.ts` 的 `state` 中维护 `knownConversationJobIds: Set<string>` 与 `userLockedSelection: boolean`。
- **流转规则**：
  1. 当收到新的 `jobs` 列表时，先按当前 `activeConversationId` 过滤出本对话的任务集合 `convJobs`。
  2. 如果用户之前在列表里主动点击了某条非运行中任务（或非最新任务），设 `userLockedSelection = true`；点击当前最新运行中任务时设 `userLockedSelection = false`。
  3. 遍历 `convJobs`，查找“**此前不在 `knownConversationJobIds` 中、且 `status === 'running'`**”的新任务：如果存在（按 `createdAt` 取最新的一条），说明刚刚发起了新的派单或返工，此时无论 `userLockedSelection` 为何，都自动把 `selectedJobId` 切到该新任务，并重置 `userLockedSelection = false`、`activeTab = 'monitor'`（当处于监工上下文时），同时把所有已知 ID 更新到 `knownConversationJobIds`。
  4. 这样既实现了“返工新任务自动跟焦”，又保证用户在查看老任务历史时不因常规 2.5 秒轮询而被强制拉走。

## Risks / Trade-offs

- **[Risk] Windows / 部分旧版 `codex-cli` 子进程缓冲输出导致误报静默超时** → Mitigation：只要 `stdout` 或 `stderr` 有任意非空行到达（包括非 JSON 日志或 reasoning delta），均刷新 `lastEventAt`；且默认 `idle_timeout_sec = 90` 并采用**软告警不杀进程**，不会误杀正在深度推理的正常任务。
- **[Risk] 临时 Schema 文件在异常退出或进程崩溃时残留** → Mitigation：在 `executeCodexTask` 的任务终态回调中统一清理临时 Schema 文件，与现有的 `lastMsgFile` 清理逻辑共用安全 `try/catch` 清理路径。
- **[Risk] `codex review` 命令行参数与 `codex exec` 不完全一致** → Mitigation：分别为 `codex exec` 与 `codex review` 独立探测 `--help` 是否支持 `--output-schema`，不支持时无缝退化为 Prompt 约束 + 宽松 JSON 提取，绝不传非法 CLI 参数导致直接退出。
- **[Risk] 自动追踪新任务在初始首次加载所有历史任务时误触发切换** → Mitigation：首次拉取到有效 `jobs` 列表初始化 `knownConversationJobIds` 时，仅同步已知集合，不把历史已存在任务当作“新产生”；只有后续增量轮询发现新出现的 `running` 任务才触发自动切焦点。
