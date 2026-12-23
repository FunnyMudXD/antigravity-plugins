## Context

`codex-bridge`（`v0.3.0`）目前通过 `server/codex-runner.mjs` 为每次 `codex_exec`、`codex_resume`、`codex_review` 调用独立拉起一个一次性子进程，已稳定承载沙箱隔离、`worktree`、Git 快照回滚、规则双层透传、结构化输出契约、并发写防护、静默卡死检测与 `group_id` / `phase` 并发编排（46/46 单测通过）。

本机 Windows（`codex-cli 0.172.0`）Spike 实测表明，`codex app-server --stdio` 具备以下已验证特性：
- 通过现有 `cmd.exe /d /s /c codex.cmd app-server --stdio` 方式启动稳定，`initialize` 耗时 4ms，`stderr` 为空；
- 关闭 `stdin` 后 756ms 内优雅退出（`code: 0`），全部衍生子进程自动回收；
- 原生支持 `thread/start`、`thread/resume`、`thread/fork`、`turn/start`、`turn/steer`、`turn/interrupt`、`account/rateLimits/read`，并在运行期间主动推送 `item/agentMessage/delta`、`thread/tokenUsage/updated`、`account/rateLimits/updated`、`turn/completed` 等 JSON-RPC 通知；
- `ephemeral: true` 父线程无 rollout，无法被 `thread/fork`（`-32600`）；持久化父线程执行 `ephemeral: true` 分叉时必须携带 `excludeTurns: true`。

## Goals / Non-Goals

**Goals:**
- 在保留现有 `exec` 引擎作为兜底的基础上，新增 `codex app-server --stdio` 执行引擎，配置默认 `engine: "auto"`（优先 `app-server`，启动/握手失败透明降级 `exec`）。
- 以 MCP Server 内单例懒启动 + 空闲自动回收的方式管理 `app-server` 长连接，支持多任务按 `threadId` 多路复用，并完整兼容现有 `worktree`、Git 快照回滚、并发写防护、规则透传、结构化输出契约、静默卡死检测与同步平滑转后台。
- 新增 `codex_job_steer`（中途纠偏）与 `codex_fork`（会话分叉）两个独立 MCP 工具，升级 `codex_job_cancel` 在 `app-server` 任务上优先走 `turn/interrupt` 软中断。
- 捕获 `account/rateLimits/updated` 实时额度通知并在 `codex-account.mjs` 中优先复用热连接额度数据。
- 在 `JobStore` 中预留 `engine`、`engineFallback`、`turnId`、`parentThreadId` 等持久化字段，兼容旧版 `jobs.json`，为后续指挥台会话树视图与配额治理提供统一数据底座。

**Non-Goals:**
- 本轮不改版指挥台前端主视图（会话链路树、结构化审查卡片与配额自动切模留在下一阶段）。
- 本轮不实现交互式审批接管（不引入 `awaiting_approval` 阻塞态或审批弹窗），继续保持 `approvalPolicy: "never"` 非交互自治。
- 本轮不将 `codex_review` 切到 `review/start`，`codex_review` 继续走已稳定的 `codex review`（`exec`）链路。

## Decisions

### 1. 双引擎路由与自动降级（`auto` | `app-server` | `exec`）
- **决策**：在 `config-store.mjs` 新增 `engine` 配置项（白名单 `['auto', 'app-server', 'exec']`，默认 `'auto'`）；`codex_exec` 与 `codex_resume` 支持单次参数 `engine` 覆盖。`codex_review` 固定走 `exec` 引擎。
- **降级规则**：当路由结果为 `auto` 且 `app-server` 客户端在启动、握手（`initialize`）或探测阶段失败时，记录结构化事件并置 `job.engine = 'exec'`、`job.engineFallback = true`，透明回退到现有 `exec` 链路执行；若用户显式指定 `engine: 'app-server'` 则不静默降级，直接返回明确错误。
- **替代方案**：默认保留 `exec`、仅显式开启 `app-server`。放弃原因是调用方通常无法在派发前预知任务是否需要中途 `turn/steer`，默认 `auto` 才能让日常任务直接具备纠偏和软中断能力。

### 2. 单例懒启动长连接与空闲回收（`server/app-server-client.mjs`）
- **决策**：新增 `AppServerClient` 单例管理器（支持测试注入自定义启动器或遵循 `CODEX_CLI_PATH`）。
  - **懒启动**：首次需要 `app-server`（任务执行或热连接额度查询）时拉起子进程并完成 `initialize` + `initialized` 握手（并发首次调用共享同一初始化 Promise，避免重复拉起）。
  - **多路复用**：维护 `activeTurns`（按 `threadId` / `jobId` 分发通知事件），支持多个并发任务共享同一管道，每个线程携带各自独立的 `cwd` / `worktree` / `sandbox` / `developerInstructions`。
  - **空闲回收**：当活跃任务数归零后启动空闲定时器（默认 300s，支持配置/环境变量覆盖便于测试），到期后调用 `stdin.end()` 优雅关闭；超过宽限期（如 3s）未退出再通过 Windows `taskkill /PID /T /F` 或 `SIGTERM` 兜底清理。MCP Server 进程退出时同步清理子进程。
  - **断线收敛**：若 `app-server` 子进程意外关闭或管道报错，立即 reject 所有待决 RPC 并将所有挂在该连接上的运行中任务标记为 `failed`（附带清晰的断线错误与 stderr 摘要），清理连接引用，下次调用自动重建。
- **关于 `slimRuntime`**：启动 `app-server` 时根据全局 `slimRuntime` 决定是否附带精简 `-c` 参数；若精简启动失败，自动回退标准参数启动并标记 `slimFallback = true`。

### 3. MCP 工具面与控制原语
- **`codex_job_steer`**：参数 `job_id`（必填）、`prompt`（必填）。校验目标任务存在、状态为 `running`、运行在 `app-server` 引擎且已有活跃 `threadId` 与 `turnId`，随后调用 `turn/steer`（传 `threadId`、`expectedTurnId`、`input: [{ type: 'text', text: prompt }]`），并在任务时间线追加 `steer` 事件。若不满足前置条件（例如 `exec` 引擎任务或已终态），返回清晰中文错误并提示改用 `codex_resume`。
- **`codex_fork`**：参数支持 `thread_id` 或 `job_id`（二选一必填，传 `job_id` 时从 `JobStore` 解析对应 `threadId` 并校验父任务非 `ephemeral`）、`prompt`（必填）、`cwd`（可选，未传时继承源任务 `cwd`）、`worktree`、`sandbox`、`model`、`reasoning_effort`、`group_id`、`phase`、`ephemeral`、`sync_wait_sec`、`background`、`schema_preset` / `output_schema`、`rules` / `inject_rules`、`allow_concurrent_write` 等。
  - 服务端前置校验：若通过 `job_id` 或 `thread_id` 命中已知 `ephemeral: true` 的父任务，直接拦截并返回明确中文提示；
  - 调用 `thread/fork` 时，若本次分叉请求 `ephemeral: true`，自动附加 `excludeTurns: true` 以满足协议硬约束；
  - 拿到新 `forkedThreadId` 后，沿用与 `codex_exec` 相同的 `worktree` 准备、Git 快照、写锁防护、规则透传与 `turn/start` 流程，并在 `JobStore` 中写入 `parentThreadId`。
- **`codex_job_cancel`**：当取消目标为运行中的 `app-server` 任务时，优先发送 `turn/interrupt`（带短超时如 5s）；收到 `turn/completed`（`status: "interrupted"`）或成功响应后收尾任务并保留 `threadId`；若 `turn/interrupt` 超时或失败，再兜底本地中止并标记取消。

### 4. 非交互自治与防御性 `ServerRequest` 兜底
- 所有 `thread/start`、`thread/resume`、`thread/fork`、`turn/start` 统一传 `approvalPolicy: 'never'`。
- 在 `AppServerClient` 的 JSON-RPC 读取循环中，若收到带 `id` 和 `method` 的服务端请求（`ServerRequest`，例如 `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/tool/requestUserInput` 等），必须立即回复拒绝/取消响应（避免对端永久等待挂死），同时向关联任务的时间线写入一条警告事件。

### 5. 实时额度缓存与 `codex-account.mjs` 衔接
- `AppServerClient` 监听 `account/rateLimits/updated` 通知，将最新额度对象缓存于内存（附带 `updatedAt` 时间戳）。
- `codex-account.mjs` 的 `fetchLiveCodexRateLimits` 优先读取有效期内（如 60s 内）的热推送缓存，其次复用已连接的 `AppServerClient` 执行 `account/rateLimits/read`，仅在无热连接或查询失败时才回退原有的一次性探测与本地 `.jsonl` 解析逻辑。

### 6. `JobStore` 字段扩展与向后兼容
- `JobStore.#normalizeJobFields` 新增字段：
  - `engine`: `'exec' | 'app-server'`（旧记录默认补 `'exec'`）
  - `engineFallback`: `boolean`（默认 `false`）
  - `turnId`: `string`（当前或最近一次 `app-server` turn ID，默认 `''`）
  - `parentThreadId`: `string`（`codex_fork` 派生任务的父线程 ID，默认 `''`）
- `JobStore` 增加运行中 `app-server` 任务的句柄/控制注册能力（与 `processes` 并列或抽象统一控制回调），使 `cancelJob` 与 `steer` 可精准定位运行中任务，同时保证 `exitingWrites` 写锁释放逻辑在软中断和异常退出下均可靠执行。

## Risks / Trade-offs

- **[Risk] `codex app-server` 带有 `[experimental]` 标记，未来 CLI 升级可能微调字段或错误码** → **Mitigation**：保留完整 `exec` 引擎与 `engine: "auto"` 启动/握手失败自动降级，以及配置级强制锁定 `exec` 的逃生开关；所有 `app-server` 交互集中封装在 `app-server-client.mjs` 一处。
- **[Risk] 单例 `app-server` 进程意外崩溃会波及同时运行的多个任务** → **Mitigation**：进程关闭监听器立即收敛所有挂在该实例上的运行中任务为 `failed`、释放对应的未隔离写锁占用，并在下次调用时自动重建新实例。
- **[Risk] `turn/steer` 在竞态窗口（turn 刚结束瞬间）发出可能收到 RPC 错误** → **Mitigation**：服务端捕获 RPC 错误并返回结构化中文提示（告知任务已结束，建议改用 `codex_resume`），不破坏原任务已完成结果。
- **[Risk] 规则透传方式差异（`developerInstructions` vs prompt 拼装）** → **Mitigation**：在 `app-server` 引擎下复用现有 `resolveRulesPromptBlock` / `resolveSkillsPromptBlock` / `buildSchemaPromptBlock` 产物，并在 `turn/start` 原生透传 `outputSchema`（结构化输出更稳定），确保与 `exec` 引擎行为一致。
