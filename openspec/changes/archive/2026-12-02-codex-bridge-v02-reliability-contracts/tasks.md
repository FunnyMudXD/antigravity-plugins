## 1. 配置与数据模型演进

- [x] 1.1 在 `plugins/codex-bridge/server/config-store.mjs` 中新增 `defaultIdleTimeoutSec`（默认 `90`，支持 `0` 关闭或 `[15, 1800]` 限幅）、`autoCancelOnStall`（默认 `false`）以及预设可选字段 `schemaPreset`，并确保读取旧版 `config.json` 时平滑兜底。
- [x] 1.2 在 `plugins/codex-bridge/server/job-store.mjs` 中扩展任务字段（`idleTimeoutSec`、`lastEventAt`、`stalled`、`stallCount`、`schemaPreset`、`structuredResult`、`schemaError`、`noChangesWarning`），并在 `getJob()` / `#loadFromDisk()` 中兼容缺少这些字段的历史 `jobs.json`。

## 2. 静默卡死检测与提前唤醒

- [x] 2.1 在 `plugins/codex-bridge/server/job-store.mjs` 中实现事件心跳刷新方法（清除 `stalled` 标记并更新 `lastEventAt`）以及 `notifyStall(jobId)`，使阻塞中的 `waitForJob(jobId, waitSec)` 能够在触发停滞告警时立即返回快照。
- [x] 2.2 在 `plugins/codex-bridge/server/codex-runner.mjs` 中为 `exec` / `resume` / `review` 子进程接入基于 `lastEventAt` 的周期静默检测：默认仅写入 `stall` 时间线事件并调用 `notifyStall` 软告警（每个静默周期只报一次），当显式开启 `autoCancelOnStall` 时终止进程树并标记失败；进程退出时确保清理定时器。

## 3. 结构化输出契约与防空跑检测

- [x] 3.1 新建 `plugins/codex-bridge/server/schema-presets.mjs`，定义 `code-change`、`review-findings`、`research-brief` 三套内置 JSON Schema 契约，并提供契约解析（自定义 `output_schema` 优先于 `schema_preset`）、Prompt 约束文本生成与宽松 JSON 提取（支持 ```json 代码块回退）及容错提示工具。
- [x] 3.2 在 `plugins/codex-bridge/server/codex-runner.mjs` 中实现 `codex exec --help` 与 `codex review --help` 是否支持 `--output-schema` 的懒加载探测缓存；支持时写入临时 Schema 文件透传并在任务结束 `finally` 中清理，不支持时自动降级到 Prompt 约束并在结束后提取结果写入 `structuredResult` 或 `schemaError`。
- [x] 3.3 在 `plugins/codex-bridge/server/codex-runner.mjs` 中为正常完成的 `workspace-write` 任务增加默认空改动检测：当 `changedFiles` 为空时标记 `noChangesWarning: true`。

## 4. MCP 工具接口与文本摘要更新

- [x] 4.1 在 `plugins/codex-bridge/server/index.mjs` 中为 `codex_exec`、`codex_resume`、`codex_review` 补充 `idle_timeout_sec`、`auto_cancel_on_stall` 参数定义，并为 `codex_exec`、`codex_review` 补充 `output_schema` 与 `schema_preset` 参数及预设 `schemaPreset` 继承逻辑。
- [x] 4.2 更新 `formatJobTextSummary`：输出 `stalled` 停滞告警与建议、结构化契约解析结果或 `schemaError`、`noChangesWarning` 返工提醒，并调整 `includeConsoleHint` 文案为“首次按需打开监控，后续自动追踪”。

## 5. 指挥台自动追踪与状态展示

- [x] 5.1 在 `plugins/codex-bridge/ui/src/app.ts` 中维护已绑定对话的任务集合与用户手动选择锁定标记，实现同 `conversation_id` 下新产生 `running` 任务时自动切换 `selectedJobId`，且常规轮询不打断用户查看历史任务。
- [x] 5.2 在 `plugins/codex-bridge/ui/src/app.ts` 与 `ui/src/styles.css` 中轻量展示任务的停滞状态徽章（`stalled`）、写码空改动提示（`noChangesWarning`）与 `structuredResult` 摘要区域，并在设置页增加默认静默检测配置项。

## 6. 技能文档、版本升级与自动化验证

- [x] 6.1 更新 `plugins/codex-bridge/skills/call-gpt/SKILL.md`、`plugins/codex-bridge/skills/codex-delegate/SKILL.md` 与 `plugins/codex-bridge/agents/codex-worker.md`，精简“每轮返工必须重调 `open_codex_console`”的要求，并补充 `idle_timeout_sec`、`schema_preset` / `output_schema` 与 `noChangesWarning` 验收指引。
- [x] 6.2 将 `plugins/codex-bridge/plugin.json` 与 `plugins/codex-bridge/package.json` 的版本号更新为 `0.2.0`。
- [x] 6.3 在 `plugins/codex-bridge/tests/mcp-server.test.mjs` 中新增单元测试覆盖：静默超时软唤醒与自动终止、新事件清除 `stalled`、`schema_preset` / `output_schema` 解析与回退容错、`noChangesWarning` 标记，以及旧版配置/任务数据兼容。
- [x] 6.4 运行 `npm run build:ui` 与 `npm test` 验证前端构建与全部测试用例通过。
