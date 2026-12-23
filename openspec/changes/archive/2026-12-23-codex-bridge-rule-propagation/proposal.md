## Why

目前 `codex-bridge` 插件在调用本地 `codex-cli` 执行编码、调研或代码审查任务时，仅透传了领域技能（`skills`）与预设前缀（`promptPrefix`），并未将 Antigravity 的约束规则（Rules）带给 Codex。这导致项目中的 `GEMINI.md`、`.agents/rules/*.md` 以及全局 `~/.gemini/config/rules/*.md`（含 `always_on` 与条件规则）在跨模型协作时直接丢失，GPT 产出的代码容易偏离团队规范（例如遗漏中文注释或违背项目架构约束）。

## What Changes

- 采用**双层混合架构**为 `codex-bridge` 补齐 Antigravity 约束规则透传能力：
  - **静态原生层**：复用 `customization-manager` 已有的 `~/.codex/AGENTS.md` 同步机制，并在 `codex-bridge` 启动 `codex exec` / `codex review` 时通过 `-c` 透传 `project_doc_fallback_filenames=["GEMINI.md"]`，使 Codex CLI 原生加载项目级 `GEMINI.md`。
  - **动态补充层**：新增 `rule-resolver.mjs`，自动扫描当前项目 `.agents/rules/*.md`（兼容 `.agent/rules/*.md`）与全局 `~/.gemini/config/rules/*.md` 中 `trigger: always_on` 的规则；当 `~/.codex/AGENTS.md` 不存在或为空时，自动以 `~/.gemini/config/GEMINI.md`（兼容 `~/.gemini/GEMINI.md`）作为兜底。
- 为 `codex_exec`、`codex_review`、`codex_resume` 扩展规则控制参数：
  - 新增 `rules: string[]` 参数，支持调用方按需显式透传 `glob`、`model_decision`、`manual` 等条件规则。
  - 新增 `inject_rules: boolean` 参数与全局默认配置 `autoInjectRules`（默认 `true`）；`codex_exec` 与 `codex_review` 默认开启自动注入，`codex_resume` 默认不重复注入但支持显式传 `rules` 追加。
- 引入**分级预算注入与轻量排除过滤**：
  - 按「项目优先于全局」排序，常规规则（单条 ≤ 4 KB，总内联预算 ≤ 12 KB）剥离 YAML frontmatter 后全文内联进 prompt，超限规则自动降级为「规则名 + 只读绝对路径」。
  - 支持在规则 YAML frontmatter 中标记 `codex: false` 或通过插件配置 `excludedRules` 排除不适合非交互 `codex-cli` 的规则，并在注入区块头部附带忽略纯界面交互要求的简短提示。
- 增强任务可观测性与指挥台 UI：
  - 在任务快照与 `formatJobTextSummary` 中记录本次生效的规则清单（区分内联、路径降级与原生回退状态）。
  - 在「Codex 指挥台」设置页增加「自动注入规则」开关与「排除规则名单」配置，在任务详情页展示本次挂载的规则标签。
- 更新 `call-gpt`、`codex-delegate` 与 `codex-worker` 文档，补充条件规则透传指引。

## Capabilities

### New Capabilities

- `codex-rule-propagation`: 为 `codex-bridge` 提供 Antigravity 约束规则双层透传能力，覆盖原生回退配置、动态规则发现与去重兜底、显式排除过滤、分级预算注入、生命周期开关及指挥台可观测性。

### Modified Capabilities

<!-- 当前仓库尚无既有 openspec/specs 规范，无修改项 -->

## Impact

- **服务端核心**：`plugins/codex-bridge/server/rule-resolver.mjs`（新增）、`plugins/codex-bridge/server/config-store.mjs`、`plugins/codex-bridge/server/codex-runner.mjs`、`plugins/codex-bridge/server/job-store.mjs`、`plugins/codex-bridge/server/index.mjs`
- **指挥台前端**：`plugins/codex-bridge/ui/src/template.html`、`plugins/codex-bridge/ui/src/app.ts`、`plugins/codex-bridge/ui/src/styles.css`、`plugins/codex-bridge/ui/dist/index.html`
- **自动化测试**：`plugins/codex-bridge/tests/mcp-server.test.mjs`
- **技能与子代理文档**：`plugins/codex-bridge/skills/call-gpt/SKILL.md`、`plugins/codex-bridge/skills/codex-delegate/SKILL.md`、`plugins/codex-bridge/agents/codex-worker.md`
- **外部依赖**：依赖本机 `codex-cli` 支持 `-c project_doc_fallback_filenames=[...]` 配置覆写（当前环境实测为 `codex-cli 0.172.0`）。
