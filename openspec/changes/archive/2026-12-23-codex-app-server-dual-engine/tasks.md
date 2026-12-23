## 1. 配置、状态模型与 AppServer 客户端底座

- [x] 1.1 在 `plugins/codex-bridge/server/config-store.mjs` 中新增 `ALLOWED_ENGINES`（`auto` | `app-server` | `exec`）、默认配置 `engine: "auto"` 及配置校验清洗逻辑，保持旧版配置向后兼容。
- [x] 1.2 在 `plugins/codex-bridge/server/job-store.mjs` 中扩展任务持久化字段（`engine`、`engineFallback`、`turnId`、`parentThreadId`），补齐旧版 `jobs.json` 兼容默认值，并支持注册/清理 `app-server` 运行中任务控制句柄（用于 `steer`、`interrupt` 与异常断线收敛）。
- [x] 1.3 新增 `plugins/codex-bridge/server/app-server-client.mjs`：实现 `codex app-server --stdio` 单例懒启动长连接、`initialize`/`initialized` 握手、按 `threadId` 多路复用通知分发、空闲自动回收（`stdin.end()` 优雅退出 + 宽限期兜底清理）、异常断线收敛、防御性 `ServerRequest` 拒绝与 `account/rateLimits/updated` 实时额度缓存。

## 2. 双引擎执行路由、`steer` / `fork` / 软中断与实时额度衔接

- [x] 2.1 在 `plugins/codex-bridge/server/codex-runner.mjs` 中接入双引擎执行路径：`codex_exec`、`codex_resume` 支持 `auto`（优先 `app-server`、启动/握手失败透明降级 `exec` 并记录 `engineFallback: true`）、`app-server`、`exec` 路由；`codex_review` 保持走 `exec`；完整复用现有 `worktree`、Git 快照回滚、规则/技能透传、原生 `outputSchema` 结构化输出、静默卡死检测与 `changedFiles` 汇总。
- [x] 2.2 在 `plugins/codex-bridge/server/codex-runner.mjs` 中实现 `steerCodexJob`（调用 `turn/steer` 并记录时间线事件，妥善处理 `exec` 引擎、非运行态与竞态结束错误）、`forkCodexTask`（调用 `thread/fork` + `turn/start`、前置拦截 `ephemeral: true` 父线程、对持久化父线程的临时分叉自动补齐 `excludeTurns: true` 并记录 `parentThreadId`），以及升级 `app-server` 任务取消逻辑优先走 `turn/interrupt` 软中断（超时兜底取消且保留 `threadId`）。
- [x] 2.3 在 `plugins/codex-bridge/server/codex-account.mjs` 中优先读取 `AppServerClient` 的实时额度推送缓存或热连接 `account/rateLimits/read`，无热连接或失败时平滑回退原有探测与本地 `.jsonl` 解析逻辑。
- [x] 2.4 在 `plugins/codex-bridge/server/index.mjs` 中注册新增 MCP 工具 `codex_job_steer` 与 `codex_fork`，为 `codex_exec` / `codex_resume` 暴露可选 `engine` 参数，并确保 `codex_fork` 复用现有并发写防护（`CONCURRENT_WRITE_CONFLICT`）、`group_id` / `phase` 与同步转后台等待；同时确保 MCP Server 退出时优雅清理 `AppServerClient`。

## 3. 技能文档更新与完整自动化回归测试

- [x] 3.1 更新 `plugins/codex-bridge/skills/call-gpt/SKILL.md`、`plugins/codex-bridge/skills/codex-delegate/SKILL.md` 与 `plugins/codex-bridge/agents/codex-worker.md`，补充双引擎路由、`codex_job_steer`、`codex_fork` 与软中断说明。
- [x] 3.2 在 `plugins/codex-bridge/tests/mcp-server.test.mjs` 中补充基于 mock `codex app-server --stdio` 的全链路单测，覆盖：`auto` 正常路由与握手失败降级、显式 `app-server` 失败不静默降级、`codex_review` 保持 `exec`、并发多任务共享单例、空闲优雅回收、异常断线收敛与写锁释放、意外 `ServerRequest` 防御拒绝、`codex_job_steer` 成功与边界错误、`codex_job_cancel` 走 `turn/interrupt` 与超时兜底、`codex_fork`（含 `job_id`/`thread_id`、`worktree`、写锁冲突、`ephemeral` 父线程拦截与 `excludeTurns: true` 自动补齐）及 `account/rateLimits/updated` 实时缓存。
- [x] 3.3 运行 `npm test`（位于 `plugins/codex-bridge`）与 `openspec validate`，确保全部现有 46 项与新增单测全部通过且无回归。
