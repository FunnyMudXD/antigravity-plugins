## Why

当前 `codex-bridge`（`v0.3.0`）全部依赖一次性子进程模式（`codex exec` / `codex exec resume` / `codex review`）。在该模式下，任务一旦启动就无法中途纠偏，取消只能硬杀子进程，无法在不触发写锁冲突的前提下从既有上下文分叉出并行探索分支，且配额查询依赖一次性探针或离线 `.jsonl` 轮询。本机 Windows（`codex-cli 0.172.0`）Spike 已验证 `codex app-server --stdio` 握手耗时 4ms、支持 `turn/steer` / `thread/fork` / `turn/interrupt`、自动推送 `account/rateLimits/updated`，且 `stdin.end()` 后 756ms 内可干净回收全部子进程。现在引入双引擎底座可以在不破坏现有稳定 `exec` 能力的前提下，解锁中途纠偏、会话分叉、软中断与实时额度能力，并为后续指挥台会话树与配额治理奠定统一数据模型。

## What Changes

- **双引擎路由与透明降级**：配置新增 `engine`（`auto` | `app-server` | `exec`，默认 `auto`），`codex_exec` / `codex_resume` 优先走 `app-server` 引擎，一旦探测不支持或启动/握手失败则自动记录降级原因并无缝回退 `exec`；允许全局配置或单次调用显式锁定引擎；`codex_review` 本轮保持走稳定的 `codex review`（`exec`）链路。
- **单例懒启动 `app-server` 客户端与空闲回收**：新增 `server/app-server-client.mjs`，按需懒启动单个 `codex app-server --stdio` 子进程，按 `threadId` 多路复用多个并发任务；全部活跃任务结束后空闲满阈值（默认 5 分钟）自动 `stdin.end()` 优雅回收；进程异常退出时立即将受影响运行中任务收敛为失败并在下次调用时重建。
- **非交互自治与协议安全兜底**：本轮保持 `approvalPolicy: "never"` 与现有 `read-only` / `workspace-write`、`worktree`、Git 快照回滚、并发写防护和规则透传防线；对意外收到的 `ServerRequest`（审批/用户输入等）在协议层做防御性拒绝并记入事件时间线，避免管道挂死。
- **中途纠偏与软中断**：新增独立 MCP 工具 `codex_job_steer`（向运行中的 `app-server` 任务发送 `turn/steer`）；升级 `codex_job_cancel`，对运行中的 `app-server` 任务优先发送 `turn/interrupt` 软中断（超时再兜底取消），保留可续聊 `threadId`。
- **会话分叉与 `ephemeral` 约束防护**：新增独立 MCP 工具 `codex_fork`（支持传入 `thread_id` 或 `job_id` 自动解析），执行 `thread/fork` 后在新分叉线程启动任务并记录 `parentThreadId`，完整复用 `worktree`、并发写防护、规则透传与 `group_id` / `phase`；服务端前置拦截对 `ephemeral: true` 父线程的分叉请求，并对持久化父线程的临时分叉自动补齐 `excludeTurns: true`。
- **实时额度通知缓存与扩展字段预留**：监听 `account/rateLimits/updated` 通知并写入内存实时缓存，优先复用热连接上的 `account/rateLimits/read`；在 `JobStore` 中规范化持久化 `engine`、`engineFallback`、`turnId`、`parentThreadId` 字段，为下一阶段指挥台会话树与配额降级做好准备。
- **技能与文档同步**：更新 `call-gpt`、`codex-delegate` 与 `codex-worker` 说明新工具与双引擎用法；不修改指挥台主视图布局（仅保证新增字段向后兼容）。

## Capabilities

### New Capabilities

- `codex-app-server-engine`: 双引擎路由（`auto` / `app-server` / `exec` 与自动降级）、`app-server --stdio` 单例懒启动长连接、空闲自动回收、断线收敛、事件流与实时额度通知缓存，以及非交互防御性 `ServerRequest` 兜底。
- `codex-turn-steer-and-interrupt`: 运行中 `app-server` 任务的中途纠偏工具 `codex_job_steer`（`turn/steer`），以及 `codex_job_cancel` 对 `app-server` 任务优先采用 `turn/interrupt` 软中断。
- `codex-thread-fork`: 会话分叉工具 `codex_fork`（`thread/fork` + 新轮次执行）、`parentThreadId` 血缘记录，以及针对 `ephemeral` 父线程禁分叉和持久化父线程临时分叉补齐 `excludeTurns: true` 的协议防护。

### Modified Capabilities

<!-- 现有 exec / review / 并发原语 / 写防护 / 规则透传 / Hook 规格语义保持向后兼容，无破坏性需求变更 -->

## Impact

- **服务端新增模块**：`plugins/codex-bridge/server/app-server-client.mjs`（JSON-RPC 长连接客户端、进程生命周期与实时额度缓存）。
- **服务端改造模块**：`plugins/codex-bridge/server/codex-runner.mjs`、`plugins/codex-bridge/server/job-store.mjs`、`plugins/codex-bridge/server/config-store.mjs`、`plugins/codex-bridge/server/codex-account.mjs`、`plugins/codex-bridge/server/index.mjs`。
- **测试与文档**：`plugins/codex-bridge/tests/mcp-server.test.mjs`（新增 mock `app-server` 完整自动化单测，覆盖路由/降级/steer/fork/interrupt/空闲回收/断线收敛/实时额度）、`plugins/codex-bridge/skills/*/SKILL.md`、`plugins/codex-bridge/agents/codex-worker.md`。
- **对外契约**：新增 MCP 工具 `codex_job_steer`、`codex_fork`；`codex_exec` / `codex_resume` 新增可选参数 `engine`；`JobItem` 新增 `engine`、`engineFallback`、`turnId`、`parentThreadId` 向后兼容字段。
