## ADDED Requirements

### Requirement: 支持按需启用结构化输出契约与内置命名预设
系统 SHALL 在 `codex_exec` 与 `codex_review` 工具中支持可选参数 `output_schema`（自定义 JSON Schema 对象）和 `schema_preset`（引用内置命名契约），并在全局预设（`Preset`）中支持可选字段 `schemaPreset`。内置契约注册表 MUST 至少包含 `code-change`、`review-findings` 和 `research-brief`。未传入任何契约参数且预设未绑定时，系统 MUST 保持原有的自由文本输出行为。

#### Scenario: 未传契约参数时保持完全向后兼容
- **WHEN** 调用方调用 `codex_exec` 或 `codex_review` 时未传 `output_schema` 与 `schema_preset`，且所选预设未绑定 `schemaPreset`
- **THEN** 系统不向 `codex-cli` 传递结构化输出参数，任务按原纯文本模式执行与返回

#### Scenario: 同时传入自定义 output_schema 与 schema_preset 时的优先级
- **WHEN** 调用方同时传入 `output_schema` 和 `schema_preset`
- **THEN** 系统以显式传入的自定义 `output_schema` 为准，忽略 `schema_preset`；若仅传入未知的 `schema_preset` 名称，则校验报错并返回明确的可读提示

#### Scenario: 任务预设绑定默认结构化契约
- **WHEN** 用户或主模型使用绑定了 `schemaPreset: "review-findings"` 的预设（如 `adversarial-review`）发起任务且未显式覆盖契约参数
- **THEN** 系统自动应用 `review-findings` 契约约束本次输出

### Requirement: 兼容探测 CLI 输出 Schema 能力并安全解析结果
服务端 MUST 在本机环境中探测 `codex exec` 是否支持 `--output-schema` 参数并缓存探测结果；支持时通过临时文件传递 Schema 并在任务结束后在 `finally` 中清理临时文件；不支持时 MUST 自动回退为在 Prompt 末尾附加 JSON Schema 约束指令，并在任务结束后尝试提取解析 JSON。无论走原生透传还是回退路径，解析成功后 MUST 写入 `job.structuredResult`；解析或校验失败时 MUST 保留原始 `lastMessage` 并记录 `schemaError`，不得丢弃模型文本输出。

#### Scenario: 本机 CLI 支持 --output-schema 且返回合法 JSON
- **WHEN** 探测确认本机 `codex exec --help` 包含 `--output-schema`，任务按契约完成并返回合法 JSON 文本
- **THEN** 服务端解析该 JSON 并写入 `job.structuredResult`，在摘要文本与结构化返回体中均可获取，同时清理临时 Schema 文件

#### Scenario: 本机 CLI 不支持 --output-schema 时自动降级回退
- **WHEN** 探测发现当前 `codex-cli` 版本不支持 `--output-schema`
- **THEN** 服务端自动在发送给 Codex 的 Prompt 末尾追加该 Schema 的严格 JSON 输出指令，并在任务完成后从回复中提取并解析 JSON 写入 `job.structuredResult`

#### Scenario: 模型未按约定返回合法 JSON 时的容错处理
- **WHEN** 任务启用了输出契约但 `lastMessage` 无法解析为合法 JSON
- **THEN** 系统保留完整 `lastMessage`，将具体解析失败信息写入 `job.schemaError`，并在摘要中给出警告，而不覆盖或清空已生成的回复内容

### Requirement: 写码任务默认开启改动为空的防空跑检测
对于沙箱模式为 `workspace-write` 且成功完成（`status === "completed"`）的 `codex_exec` 或 `codex_resume` 任务，若真实工作区改动文件列表 `changedFiles` 为空，系统 MUST 默认在任务对象中标记 `noChangesWarning: true`，并在 `formatJobTextSummary` 中提示主模型可利用 `threadId` 调用 `codex_resume` 要求直接落盘修改。

#### Scenario: 写码任务结束但工作区无任何文件变动
- **WHEN** 一个 `sandbox: "workspace-write"` 的任务正常退出（退出码 0），且合并 JSONL 与 Git 差集后的 `changedFiles` 为空
- **THEN** 系统将 `job.noChangesWarning` 设为 `true`，并在文本摘要中输出“检测到本次写码任务未产生文件改动，请使用 threadId 调用 codex_resume 要求直接落盘”的警告提示

#### Scenario: 只读调研或审查任务无改动不触发空跑警告
- **WHEN** 一个 `sandbox: "read-only"` 或 `kind: "review"` 的任务正常退出且 `changedFiles` 为空
- **THEN** `job.noChangesWarning` 保持为 `false`，不输出写码空跑警告
