## Context

`codex-bridge` 是 Antigravity 的本地 GPT 调度插件，通过 MCP 协议暴露 `codex_exec`、`codex_review`、`codex_resume` 等工具，并将提示词通过 `stdin` 传给本地 `codex-cli`（当前本机版本 `0.172.0`）。在现有实现中：
- `server/skill-resolver.mjs` 已支持扫描与透传 `skills`，把 `SKILL.md` 及脚本目录的只读路径拼在 `finalPrompt` 顶部。
- 同仓库中的 `customization-manager` 插件已内置 `codex-global-rules` 同步目标，可将 Antigravity 全局主规则同步至 `~/.codex/AGENTS.md`。
- 然而，`codex-bridge` 目前并未传递任何 Antigravity 约束规则（Rules），导致项目级 `GEMINI.md`、`.agents/rules/*.md`（含 `always_on`、`glob`、`model_decision`、`manual`）及全局 `~/.gemini/config/rules/*.md` 在调用 `codex-cli` 时完全丢失。

此外，在 Windows 环境下，`codex-runner.mjs` 通过 `cmd.exe /d /s /c` 启动 `codex.cmd`，命令行参数存在长度上限与引号转义风险，因此大段动态规则内容必须继续走 `stdin` 提示词通道，而非塞进 CLI 参数。

## Goals / Non-Goals

**Goals:**
- 通过**双层混合架构**让 `codex-cli` 在不重复注入的前提下，完整继承 Antigravity 的全局与项目约束规则。
- 复用 Codex CLI 原生文档加载能力处理静态主规则（`~/.codex/AGENTS.md` 与项目 `GEMINI.md` 回退），同时通过新增 `rule-resolver.mjs` 补齐 `.agents/rules/*.md` 与 `~/.gemini/config/rules/*.md`。
- 保证常规编码红线高可靠生效（小规则全文内联），并防止超大规则撑爆上下文（超限自动降级为只读路径）。
- 提供确定性的噪声过滤机制（frontmatter `codex: false` + 排除名单）与生命周期开关（全局配置 + 单次参数）。
- 在任务快照、文本摘要与「Codex 指挥台」UI 中提供清晰的可观测性，方便排查规则是否生效。

**Non-Goals:**
- 不在 `codex-bridge` 中自动修改 `~/.codex/AGENTS.md` 或 `~/.codex/config.toml`（静态同步继续归 `customization-manager` 负责）。
- 不在服务端做基于正则或启发式关键词的规则正文段落裁剪，也不自动解析 `prompt` 文本去猜测 `glob` 规则匹配（条件规则由调用方通过 `rules: [...]` 显式传入）。
- 不在指挥台「手动派发」页新增复杂的规则多选器或实时字节预览（保持 UI 改动轻量，仅在设置页和任务详情页补齐能力）。

## Decisions

### 1. 采用双层混合架构（原生静态层 + Bridge 动态层）
- **决策**：
  - **静态层**：全局主规则信任本机 `~/.codex/AGENTS.md`；在 `codex-runner.mjs` 的 `buildCodexArgs` 中为 `exec` 和 `review` 增加轻量 CLI 参数 `-c 'project_doc_fallback_filenames=["GEMINI.md"]'`（仅在启用规则注入时追加），使 Codex 原生将项目级 `GEMINI.md` 作为 `AGENTS.md` 的回退文件加载。
  - **动态层**：新增 `server/rule-resolver.mjs`，扫描项目与全局的拆分规则目录并拼装规则区块，插入 `finalPrompt`（位于技能区块之后、预设前缀之前）。
- **理由**：静态主规则享有 Codex 原生指令层级的高权重且零重复开销；动态层专注补齐 Codex 原生无法理解的 Antigravity frontmatter 规则，同时走 `stdin` 避开 Windows 命令行长度限制。
- **备选方案**：曾考虑“纯服务端 Prompt 注入全部规则”和“纯主模型摘要透传”，前者容易与 `~/.codex/AGENTS.md` 重复注入，后者在长对话和面板手动直发时不可靠。

### 2. 扫描范围与触发策略：自动带入 `always_on` + 显式透传 `rules: [...]`
- **决策**：
  - 自动扫描路径按优先级从高到低为：
    1. 项目规则：从 `cwd` 向上至 Git 根目录（若非 Git 仓库则仅当前 `cwd`）沿途的 `.agents/rules/*.md` 与 `.agent/rules/*.md`。
    2. 全局规则：`~/.gemini/config/rules/*.md`。
  - 默认仅自动选中 `trigger: always_on`（或无 frontmatter 的独立 `.md` 规则文件）的规则；`glob`、`model_decision`、`manual` 规则仅在调用方通过 `rules: [...]` 参数显式指定名称（文件名去 `.md` 或 frontmatter 标识，大小写不敏感）时才带入。
- **理由**：与 Antigravity 自身的渐进式披露语义保持一致，既不遗漏常驻约束，又避免自动猜路径误触发无关 `glob` 规则。

### 3. 全局主规则衔接去重：存在即信任，缺失才兜底
- **决策**：动态层启动前检查 `~/.codex/AGENTS.md`（支持 `CODEX_HOME` 环境变量）是否存在且包含非空文本。若存在，则跳过 `~/.gemini/config/GEMINI.md`（及 `~/.gemini/GEMINI.md`）；仅当 `~/.codex/AGENTS.md` 不存在或为空时，才将全局 `GEMINI.md` 作为兜底规则纳入动态层（优先级低于项目规则）。
- **理由**：尊重用户通过 `customization-manager` 同步或手工为 Codex 精简过的 `~/.codex/AGENTS.md`，避免重复注入或把已删掉的交互噪声重新塞回，同时为未同步环境提供零配置兜底。

### 4. 分级预算注入：小规则全文内联 + 超限自动降级为只读路径
- **决策**：
  - 排序原则：项目规则优先于全局规则，同作用域内显式传入的 `rules` 优先于自动扫描的 `always_on`，其余按名称字典序稳定排序。
  - 预算阈值：单条规则剥离 YAML frontmatter 后的正文 UTF-8 字节数 ≤ `4096`（4 KB）且当前累计内联字节数 + 本条 ≤ `12288`（12 KB）时，直接全文内联进 prompt。
  - 降级机制：单条超 4 KB 或超出 12 KB 总内联预算的规则，自动降级为「规则名 + 作用域 + 简介 + 只读绝对路径」条目，提示 Codex 按需读取，严禁修改规则源文件。
- **理由**：短小的编码红线直接内联可避免 GPT 偷懒跳过读取，而路径降级可防止超长规范文件撑爆上下文。

### 5. 噪声过滤：轻量显式排除 + 区块头部提示
- **决策**：
  - 解析规则 YAML frontmatter 时，若检测到 `codex: false`（布尔或字符串 `"false"`），直接跳过该规则。
  - 在 `config-store.mjs` 中新增 `excludedRules: string[]`（默认 `[]`），命中排除名单（按规则名大小写不敏感匹配）的规则在自动扫描时跳过；若用户某次显式在 `rules` 参数中点名该规则，可选择遵循显式优先或记录告警（默认显式点名优先，避免手动传参却无声失效）。
  - 在注入的规则区块顶部固定附带一句简短提示：「以下规则来自 Antigravity 工作区/全局配置，请严格遵守其中的编码与工程约束；若包含仅适用于对话界面的交互约定，在非交互执行模式下可忽略。」
- **理由**：零侵入现有规则正文，不破坏 Antigravity 与 `customization-manager` 的原有解析逻辑。

### 6. 任务生命周期与可观测性
- **决策**：
  - `codex_exec`（含 `workspace-write` 与 `read-only`）和 `codex_review` 默认按 `config.autoInjectRules`（默认 `true`）自动注入；允许调用方通过单次参数 `inject_rules: false` 临时关闭。
  - `codex_resume` 默认不自动注入 `always_on` 规则（首轮已在 `thread_id` 上下文中），但支持传入 `rules: [...]` 在返工时按需追加新命中的条件规则。
  - 在 `job-store.mjs` 任务快照中持久化 `rulesMeta`（包含 `inlineRules`、`pathRules`、`excludedRules`、`missingRules`、`nativeFallbackEnabled`、`globalFallbackUsed`），并在 `formatJobTextSummary` 与指挥台 UI 任务详情中展示规则标签；指挥台「设置」页增加「自动注入规则」开关与「排除规则名单」输入框。

## Risks / Trade-offs

- **[Risk] 本机旧版 `codex-cli` 若不支持 `project_doc_fallback_filenames` 可能导致启动报错** → **Mitigation**：当前本机实测为 `codex-cli 0.172.0` 已支持该配置；在 `config-store.mjs` 中保留 `autoInjectRules` 开关（关闭时不同时追加该 `-c` 参数），并在文档和单测中覆盖参数拼接与关闭场景。
- **[Risk] Windows `cmd.exe` 下 `-c project_doc_fallback_filenames=["GEMINI.md"]` 的引号转义可能被吞掉或截断** → **Mitigation**：复用并核验 `codex-runner.mjs` 现有的 `quoteCmdArg` 对方括号与双引号的转义逻辑，在 `tests/mcp-server.test.mjs` 中添加 Windows 引号转义断言，并在实施后通过 `codex` CLI 实测验证。
- **[Risk] 同名规则同时存在于项目与全局目录时可能造成重复注入** → **Mitigation**：在 `rule-resolver.mjs` 中按标准化规则名（与真实路径）去重，严格遵循「项目覆盖全局」原则。
- **[Risk] 规则文件包含 `@[label](path)` 引用语法时，仅内联主文件可能漏掉被引用内容** → **Mitigation**：首版保持简洁不递归展开外部文件，避免路径穿越与体积失控；若正文包含引用，GPT 在工作区内可按需自行查看。
