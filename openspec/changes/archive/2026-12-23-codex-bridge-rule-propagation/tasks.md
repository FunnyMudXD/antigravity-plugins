## 1. 配置与规则解析模块

- [x] 1.1 在 `plugins/codex-bridge/server/config-store.mjs` 中新增 `autoInjectRules`（默认 `true`）与 `excludedRules`（默认 `[]`）配置项，并补充类型清洗与持久化逻辑
- [x] 1.2 新增 `plugins/codex-bridge/server/rule-resolver.mjs`，实现规则目录扫描（项目 `.agents/rules/*.md` / `.agent/rules/*.md` 向上至 Git 根，以及全局 `~/.gemini/config/rules/*.md`）与 YAML frontmatter 解析（`trigger`、`description`、`codex`）
- [x] 1.3 在 `rule-resolver.mjs` 中实现全局主规则去重兜底逻辑：检测 `~/.codex/AGENTS.md`（支持 `CODEX_HOME`）非空存在时跳过全局 `GEMINI.md`，缺失或为空时兜底纳入 `~/.gemini/config/GEMINI.md`（兼容 `~/.gemini/GEMINI.md`）
- [x] 1.4 在 `rule-resolver.mjs` 中实现过滤与分级预算拼接：支持 `codex: false` 与 `excludedRules` 排除、项目覆盖全局去重、按「项目优先于全局」排序、单条 ≤ 4 KB 且总内联 ≤ 12 KB 时全文内联，超限自动降级为只读绝对路径，并在区块头部附带非交互忽略纯界面交互约定提示

## 2. 执行器与 MCP 服务端集成

- [x] 2.1 修改 `plugins/codex-bridge/server/codex-runner.mjs`，在 `buildCodexArgs` 中为启用规则注入的 `exec` 与 `review` 任务追加 `-c project_doc_fallback_filenames=["GEMINI.md"]`，并核验 Windows `quoteCmdArg` 对方括号与双引号的安全转义
- [x] 2.2 修改 `plugins/codex-bridge/server/job-store.mjs`，支持在任务快照中持久化 `rulesMeta`（含内联规则、路径降级规则、排除规则、缺失规则及回退状态）
- [x] 2.3 修改 `plugins/codex-bridge/server/index.mjs`，为 `codex_exec`、`codex_review`、`codex_resume` 扩展 `rules` 与 `inject_rules` 参数；在 `exec` / `review` 中按配置与参数接入 `rule-resolver`，在 `resume` 中仅对显式传入的 `rules` 进行追加解析，并在 `formatJobTextSummary` 中输出生效规则摘要

## 3. Codex 指挥台前端与文档更新

- [x] 3.1 修改 `plugins/codex-bridge/ui/src/template.html`、`plugins/codex-bridge/ui/src/app.ts`（及必要样式），在「设置」页增加「自动注入 Antigravity 规则」开关与「排除规则名单」配置项，在「任务详情」中展示本次命中的规则标签
- [x] 3.2 在 `plugins/codex-bridge` 目录执行 `npm run build:ui` 重新构建 `ui/dist/index.html`
- [x] 3.3 更新 `plugins/codex-bridge/skills/call-gpt/SKILL.md`、`plugins/codex-bridge/skills/codex-delegate/SKILL.md` 与 `plugins/codex-bridge/agents/codex-worker.md`，补充规则自动透传说明及条件规则 `rules: [...]` 传参指引

## 4. 自动化测试与验证

- [x] 4.1 在 `plugins/codex-bridge/tests/mcp-server.test.mjs` 中补充单元测试，覆盖 `always_on` 扫描、条件规则显式传入、项目覆盖全局去重、`~/.codex/AGENTS.md` 存在跳过/缺失兜底、4 KB/12 KB 预算内联与路径降级、`codex: false` 与 `excludedRules` 过滤、`resume` 不重复注入以及 Windows `quoteCmdArg` 参数转义
- [x] 4.2 运行 `plugins/codex-bridge` 测试套件并核验全部用例通过，同时在本地实测 `codex-cli` 接受 `-c project_doc_fallback_filenames=["GEMINI.md"]` 参数无报错
