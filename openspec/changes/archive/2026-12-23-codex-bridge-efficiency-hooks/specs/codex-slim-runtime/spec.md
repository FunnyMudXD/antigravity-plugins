## ADDED Requirements

### Requirement: 默认开启精简运行时启动（slim_runtime）并在不兼容时自动回退
系统 SHALL 在全局配置中新增 `slimRuntime`（默认 `true`），并在 `codex_exec`、`codex_review`、`codex_resume` 工具中支持可选布尔参数 `slim_runtime` 覆盖全局默认。当启用精简运行时，服务端在启动 `codex` 子进程时 MUST 通过只读配置覆写参数（`-c` / `--disable`）屏蔽本机桌面端配置的无关 MCP Server、插件与记忆读写，以降低冷启动延迟；若探测或首次启动因旧版 CLI 不支持相关参数而失败，系统 MUST 自动平滑回退到标准启动参数并缓存探测结果，不得导致任务直接失败。

#### Scenario: 默认启用 slim_runtime 并透传精简参数
- **WHEN** 全局配置 `slimRuntime` 为默认值 `true`，调用方发起 `codex_exec` 且未显式传 `slim_runtime: false`
- **THEN** 服务端按本机探测结果附加精简运行参数启动 `codex`，并在任务元数据中记录 `slimRuntime: true`

#### Scenario: 单次任务显式关闭精简运行时以保留桌面端 MCP
- **WHEN** 调用方发起 `codex_exec` 并显式传入 `slim_runtime: false`
- **THEN** 服务端不附加屏蔽 MCP/插件的参数，完整继承用户 `~/.codex/config.toml` 配置

#### Scenario: 旧版 CLI 不支持精简参数时自动回退
- **WHEN** 能力探测发现当前 `codex-cli` 不支持 `--disable` 或对应 `-c` 键
- **THEN** 系统自动回退为标准启动参数继续执行任务，并在任务元数据中标注回退状态，不中断任务

### Requirement: 支持默认关闭、按需开启的临时会话模式（ephemeral）
系统 SHALL 在全局配置中新增 `ephemeral`（默认 `false`），并在 `codex_exec` 与 `codex_review` 中支持可选布尔参数 `ephemeral` 覆盖全局默认。当启用 `ephemeral: true` 且本机 CLI 支持 `--ephemeral` 时，服务端 MUST 向子进程传递 `--ephemeral` 以避免将临时任务写入 Codex 桌面端历史；未开启时保持默认持久化，确保所有任务默认可被 `codex_resume` 追问或返工。

#### Scenario: 默认关闭 ephemeral 以保留 codex_resume 能力
- **WHEN** 调用方未显式传入 `ephemeral: true` 且全局配置保持默认 `false`
- **THEN** 服务端不传递 `--ephemeral`，任务正常落盘并支持后续 `codex_resume`

#### Scenario: 显式开启 ephemeral 且结果摘要提示不可续聊
- **WHEN** 调用方传入 `ephemeral: true`（或全局开启）发起一次性调研或审查
- **THEN** 服务端在探测支持后传递 `--ephemeral`，并在任务元数据与摘要中标注 `ephemeral: true`
