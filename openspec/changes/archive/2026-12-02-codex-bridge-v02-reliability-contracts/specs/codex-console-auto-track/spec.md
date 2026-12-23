## ADDED Requirements

### Requirement: 指挥台在绑定对话上下文时自动追踪新产生的运行中任务
当 Codex 指挥台前端已处于特定对话作用域（存在非空的 `activeConversationId`）时，在定时轮询或状态刷新期间一旦检测到该对话下新创建了 `status === "running"` 的任务，前端 SHALL 自动将当前选中任务 `selectedJobId` 切换到该新任务并聚焦到最新进度（若用户当前未手动锁定查看其他历史任务）。

#### Scenario: 同对话返工产生新任务时自动切换焦点
- **WHEN** 右侧边栏已绑定 `conversation_id: "conv-1"` 并正在展示上一轮任务 `job_1`，随后主模型以同一 `conversation_id` 发起了 `codex_resume` 生成新任务 `job_2`（`running`）
- **THEN** 前端在下一次轮询刷新拿到 `job_2` 后自动将 `selectedJobId` 切换为 `job_2`，用户无需主模型再次调用 `open_codex_console` 即可看到最新时间线

#### Scenario: 其他对话产生的新任务不抢占当前侧边栏焦点
- **WHEN** 右侧边栏当前绑定 `conversation_id: "conv-1"`，此时另一个并行对话 `conv-2` 启动了新的 `running` 任务 `job_other`
- **THEN** 当前侧边栏忽略 `job_other`，保持 `conv-1` 的原有聚焦任务不变

### Requirement: 用户手动查看历史任务时的防抢焦点保护
当用户主动在任务列表中点击切换查看某条非最新或已结束的历史任务时，前端 SHALL 记下用户主动选择状态；在该次手动查看期间，即使轮询刷新数据，也不得强行打断用户把焦点拉回旧任务，仅当本对话**新诞生了此前未出现过的 `running` 任务**，或用户重新切回最新运行中任务时，才恢复自动追踪。

#### Scenario: 用户浏览历史任务不被常规轮询重置
- **WHEN** 用户正在查看历史任务 `job_old` 的 Diff 与输出，后台轮询刷新了全局状态但没有新创建的本对话 `running` 任务
- **THEN** 面板保持选中 `job_old`，不跳回其他任务

### Requirement: 精简技能文档与服务端提示以消除重复调面板约束
系统 MUST 同步更新 `call-gpt`、`codex-delegate`、`codex-worker` 文档以及 `formatJobTextSummary` 的后台启动提示：当该对话已打开过指挥台后，后续多轮 `codex_resume` 返工不再强制要求每轮都重新调用 `open_codex_console`，仅在首轮启动或需要主动唤起面板时调用。

#### Scenario: 返工轮次按新 SOP 减少无效工具调用
- **WHEN** 主模型或 `codex-worker` 已在首轮调用过 `open_codex_console` 打开当前对话的监控面板，并在后续执行 `codex_resume`
- **THEN** 主模型可以直接调用 `codex_job_status(job_id, wait_sec: 90)` 等待结果，依赖指挥台自动追踪展示新任务时间线
