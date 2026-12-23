## Context

`codex-bridge` 当前采用「Node.js MCP Server + 内存子进程表 + 磁盘 `jobs.json` 持久化 + 零依赖生命周期 Hook + MCP App 指挥台」架构。为避免破坏已验证的 `codex exec`、`worktree`、Git 快照回滚与前端修复成果，`v0.3.0` 坚持在现有 MCP 工具和数据结构上做向后兼容扩展，不新增 MCP 工具名，不引入 `queued` 复杂状态机，也不提前重构前端分组视图（留给 `v0.4.0`）。

## Goals / Non-Goals

**Goals:**
- 为所有任务提供轻量的 `groupId`（对应工具参数 `group_id`）与 `phase` 元数据，支持 `codex_resume` 自动继承原任务 `groupId`。
- 为 `codex_job_status` 提供 `job_ids` 与 `group_id` 联合等待能力（`wait_mode: "any" | "all"`，默认 `"any"`），并在返回时批量执行 Hook 自动 ACK。
- 为 `codex_job_cancel` 提供 `job_ids` 与 `group_id` 批量取消能力，按组一键止损。
- 在服务端建立同目录（归一化 `cwd`）并发写入硬防护，防止多任务未隔离时覆写文件与污染回滚快照。
- 建立 `codex-worker` 与 `run_workflow` 的清晰契约与技能范式，并在指挥台只读展示 `group` / `phase` 徽章。

**Non-Goals:**
- 不引入 `codex app-server --stdio` 长连接、中途纠偏或 `fork` 树（后续独立提案评估）。
- 不引入服务端任务排队状态机（`queued`）。
- 不重构指挥台前端布局，不做按 `group_id` 折叠分组或会话链路树（留给 `v0.4.0`）。

## Decisions

### 1. 任务分组字段与向后兼容策略
- 在 `JobStore.#normalizeJobFields` 与 `createJob` 中新增 `groupId: String(item.groupId || '').trim().slice(0, 80)` 与 `phase: String(item.phase || '').trim().slice(0, 60)`。
- `group_id` 与 `phase` 仅作为轻量标识符存储与展示，允许字母、数字、连字符、下划线、点号、斜杠与中文；读取旧版 `jobs.json` 时自动补齐为空字符串 `""`。
- `codex_resume` 未显式传入 `group_id` 时，从 `prevJob`（通过 `thread_id` 或 `use_last` 定位）自动继承 `groupId`；`phase` 默认不强制继承，若调用方传入则记录新阶段名（例如 `rework`），未传则留空或保持空字符串。

### 2. `JobStore.waitForJobs` 联合等待与批量 ACK 设计
- 在 `JobStore` 中新增：
  - `listJobsByGroup(groupId, limit = MAX_STORED_JOBS)`：按创建时间倒序返回 `job.groupId === cleanedGroupId` 的任务。
  - `findConflictingWriteJob(cwd)`：查找 `status === 'running'`、`sandbox === 'workspace-write'`、`worktree !== true` 且 `normalizeProjectPath(job.cwd) === normalizeProjectPath(cwd)` 的任务。
  - `ackJobsNotifications(jobIds)`：批量对指定任务 ID 执行与 `ackJobNotifications` 一致的未读终态/停滞确认，并合并为单次 `#persist()` 写入磁盘，减少 Windows 频繁原子重命名开销。
  - `waitForJobs(jobIds, waitSec, waitMode = 'any')`：
    - 规范化 `jobIds`（去重去空），区分已存在任务与缺失任务（`missingIds`）。
    - 先检查初始快照：
      - 若不存在任何 `running` 任务，或 `waitSec <= 0`，立即返回当前快照；
      - 若 `waitMode === 'any'`，记录每个目标 `running` 任务在等待开始前的 `stallCount` 基线，只要任一目标任务已经处于非 `running` 终态（注意：调用方在发起联合等待时如果组内已有先完成的任务，仅针对 `running` 任务等待会更合理，还是直接返回？设计约定：
        - 当 `waitMode === 'all'` 时，等待直到**所有**目标任务都离开 `running` 状态，或达到 `waitSec` 超时；
        - 当 `waitMode === 'any'` 时，若目标集合中原本存在 `running` 任务，则等待直到「任一原本 `running` 的任务进入终态（`completed`/`failed`）或触发新一次停滞（`stalled === true && stallCount > baselineStallCount`）」，或达到 `waitSec` 超时；若目标集合里原本就**没有** `running` 任务，则立即返回。
        - 这一语义避免「组里 3 个任务第 1 个刚完成，主模型再调 `wait_mode: "any"` 等待剩下 2 个时因第 1 个已是 completed 而发生空转死循环」的关键坑！
    - 复用现有 `this.waiters`（按 `jobId` 注册同一个唤醒回调），当任一目标任务状态变化或停滞唤醒时重新评估终止条件，满足条件或到达 `waitSec` 时统一清理所有 waiter 与 timer 并返回结构化结果（含 `jobs`、`summary`、`missingJobIds`、`waitMode`、`timedOut`）。
- 在 `server/index.mjs` 的 `codex_job_status` 中：
  - 参数优先级：`job_ids`（非空数组）或 `group_id`（非空字符串）进入批量模式；若仅传 `job_id` 走既有单任务路径（100% 向后兼容）；三者均未传则返回最近任务列表（不触发 ACK）。
  - 批量模式下：先解析目标 `jobIds`（若同时传 `group_id` 与 `job_ids`，取交集或以 `job_ids` 过滤该组内任务；若仅传 `group_id` 则取该组全部任务），调用 `waitForJobs`（当 `wait_sec > 0`），随后对返回的每个任务调用 `ackJobsNotifications`，输出清晰的分组状态汇总文本（总计、running/completed/failed/stalled 计数及逐条明细）和结构化 `structuredContent`。

### 3. `codex_job_cancel` 按组/批量取消设计
- 将 `codex_job_cancel` 的 `inputSchema` 从 `required: ['job_id']` 调整为三选一校验（`job_id`、`job_ids`、`group_id` 至少传一个）。
- 单 `job_id` 保持原有返回结构完全兼容。
- 传入 `group_id` 或 `job_ids` 时，在 `JobStore.cancelJobs(jobIds)` 中逐条检查目标任务：仅终止 `status === 'running'` 的任务，已结束或不存在的任务如实记录原因（`skipped` / `not_found`），返回 `{ cancelledCount, skippedCount, total, results, groupId }`，确保部分任务已结束时不会影响其余运行中任务的正常终止。

### 4. 服务端并发写入硬防护（Concurrent Write Guard）
- 保护范围仅限单个 MCP 服务实例。启动互斥和写入占用都保存在进程内，多个实例即使共用同一份 `jobs.json` 也不会互相加锁。跨实例并行写入需要使用独立工作树或由调用方串行调度。
- 触发时机：在 `server/index.mjs` 的 `dispatchTask` 正式调用 `executeCodexTask` 启动子进程之前（覆盖 `codex_exec` 和 `codex_resume`；`codex_review` 固定为 `read-only` 自然免检）。
- 判定条件：当本次任务满足 `sandbox === 'workspace-write'`、`worktree !== true` 且 `allowConcurrentWrite !== true` 时，调用 `jobStore.findConflictingWriteJob(targetCwd)`。
- 拦截行为：若命中冲突任务 `conflictJob`，直接返回 MCP `isError: true` 结果（不创建新 job 记录、不启动子进程），返回文案和结构化载荷包含：
  - `error: 'CONCURRENT_WRITE_CONFLICT'`
  - `conflictJobId: conflictJob.id`、`conflictGroupId: conflictJob.groupId`、`cwd: targetCwd`
  - 明确的三种解决路径：等待 `conflictJob.id` 结束、传入 `worktree: true` 隔离执行、或改用 `sandbox: "read-only"`（若确需并发写可显式传 `allow_concurrent_write: true`）。

### 5. `run_workflow` 编排融合与最小 UI 联动
- `agents/codex-worker.md`：增加输入参数清单（`group_id`、`phase`、`worktree`、`schema_preset`、`conversation_id`）与面向 `run_workflow` 的固定结构化回报格式，强调在并行写模块时必须带 `worktree: true`。
- `skills/codex-delegate/SKILL.md` & `skills/call-gpt/SKILL.md`：更新工具速查表的新参数（`group_id`、`phase`、`allow_concurrent_write`、`job_ids`、`wait_mode`），新增「轻量并发 vs `run_workflow` 编排」选型边界与两个精简可直接套用的 Python 模板。
- `ui/src/app.ts`：仅在现有任务列表元信息/详情状态徽章渲染处追加只读 `group:<groupId>` 与 `phase:<phase>` 徽章（复用现有 badge CSS 类，**不修改 `styles.css` 与 `template.html`**），构建后检查 `ui/dist/index.html` 正常产出。

## Risks / Trade-offs

- **风险 1：`wait_mode: "any"` 在组内已有已完结任务时发生瞬间空转**
  - **缓解**：明确约定 `any` 模式仅监听「开始等待时仍处于 `running` 状态的任务」的状态跃迁或新停滞事件，彻底杜绝空转。
- **风险 2：`codex_resume` 继承 `worktree` 语义与并发写护栏的交互**
  - **缓解**：`codex_resume` 默认在原 `cwd` 上以 `workspace-write` 运行，同样受并发写护栏保护；如果同目录已有另一个运行中写任务，会被安全拦截并提示等待。
- **风险 3：误伤前序对话刚修好的前端 UI**
  - **缓解**：明确限制前端只允许在 `ui/src/app.ts` 现有徽章渲染点追加 2 个只读标签，禁止改动 `styles.css`、布局结构与既有事件处理逻辑。
