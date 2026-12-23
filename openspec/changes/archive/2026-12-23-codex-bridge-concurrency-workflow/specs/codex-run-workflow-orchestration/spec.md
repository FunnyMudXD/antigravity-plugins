## ADDED Requirements

### Requirement: codex-worker 子代理支持并发元数据透传与 run_workflow 结构化回报
`plugins/codex-bridge/agents/codex-worker.md` SHALL 明确约定子代理在被主对话或 `run_workflow` 调度时：
- 透传上游传入的 `group_id`、`phase`、`worktree`、`schema_preset`、`conversation_id` 参数给 `codex_exec` / `codex_review` / `codex_resume`；
- 在并行写任务中要求显式使用 `worktree: true` 或独立仓库目录，遇到 `CONCURRENT_WRITE_CONFLICT` 时不得盲目传 `allow_concurrent_write: true`，应向调用方汇报冲突；
- 按结构化字段（`job_id`、`thread_id`、`group_id`、`phase`、`status`、`changed_files`、核心结论）回报结果，适配 `run_workflow` 的 `schema` 校验。

#### Scenario: run_workflow 调度 codex-worker 执行并行子任务
- **WHEN** 编排脚本通过 `agent(type_name="codex-worker", schema=...)` 并行派发多个模块任务
- **THEN** `codex-worker` 指令清晰约束参数透传、worktree 隔离原则与结构化回报格式

### Requirement: 技能文档补齐轻重并发选型分界线与标准 run_workflow 范式
`plugins/codex-bridge/skills/codex-delegate/SKILL.md` 与 `plugins/codex-bridge/skills/call-gpt/SKILL.md` SHALL 更新 MCP 工具参数速查表（包含 `group_id`、`phase`、`allow_concurrent_write`、`job_ids`、`wait_mode`），并明确：
- 2–3 个简单并行任务优先直接使用 `codex_exec(group_id, background: true)` + `codex_job_status(group_id, wait_sec)` + `codex_job_cancel(group_id)`；
- 多阶段扇出/聚合任务使用 `run_workflow` 配合 `codex-worker`，并提供「多视角只读并行调研/审查」与「多模块 `worktree: true` 并行实现 + 串行验收」两类标准 Python 模板。

#### Scenario: 主模型按技能指引选择合适的并发方式
- **WHEN** 主模型阅读 `codex-delegate` 或 `call-gpt` 技能文档准备并行委派多个 Codex 任务
- **THEN** 文档清晰说明轻量 MCP 组并发与 `run_workflow` 编排的适用场景、参数用法及冲突防护规则
