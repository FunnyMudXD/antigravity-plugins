## Why

`codex-bridge` 后端已完成双引擎（`app-server` + `exec`）、分组阶段（`groupId` / `phase`）、会话分叉（`codex_fork`）、运行中纠偏（`codex_job_steer`）与结构化输出契约底座，但对话侧栏（`aux_pane`）前端在会话隔离未绑定态、多任务分组切换、详情信息层级与结构化结果展示上存在明显短板。用户手动重开侧栏或任务漏传 `conversation_id` 时容易看到空屏且无法认领，多任务并发时单行下拉框无法直观呈现分组与阶段状态，详情顶部徽章混排挤压了核心时间线空间。

## What Changes

- **侧栏会话隔离与未绑定态体验增强**：
  - 后端 `app_get_dashboard_state` 新增轻量隔离感知摘要（`paneScopeMeta`：未归属任务列表摘要、已有对话会话摘要与跨对话运行中计数），在严格不穿透其他对话任务明细的前提下消除“盲区空屏”。
  - 新增 `app_bind_job_conversation`（或复用 `jobStore.bindJobConversation` 能力）支持用户在侧栏显式将未归属任务认领到当前侧栏会话，或主动关联到某个已有对话会话。
  - 补齐 `codex_fork` 后端创建任务时自动继承父任务 `conversationId`、`conversationTitle`、`projectName` 与 `groupId`（未显式传参时）。
- **侧栏多任务分组切换器与全局分组视觉标识**：
  - 按 `ui-ux-pro-max` 极简瑞士网格与高密度操作台风格，将侧栏原生 `<select>` 替换为「紧凑聚焦条 + 可展开的分组迷你列表」，收起时仅占单行并显示运行中计数，展开后按 `groupId` 归组展示每条任务的状态点、`phase` / `kind`、引擎/耗时与提示词摘要。
  - 全局面板（`global`）任务队列同步增强按 `groupId` 的视觉分组标识。
- **监工详情三层信息层级与新字段接入**：
  - 前端 `JobItem` 类型补齐 `engine`、`engineFallback`、`turnId`、`parentThreadId`、`kind: 'fork'`。
  - 详情头部重构为三层：主状态与核心操作行、紧凑执行摘要条（展示 `engine`/降级、`groupId`/`phase`、`sandbox`/Worktree、工作目录短名、运行模式徽章与 `parentThreadId` 可点击链路）、默认收起的「指令与完整元信息」抽屉（释放首屏空间给时间线与产出）。
- **结构化契约专用卡片视图**：
  - 为内置三套契约（`review-findings`、`code-change`、`research-brief`）提供高可读结构化卡片视图（含严重级别语义色与可点击打开的文件/行号链接），并保留「卡片 / 原始 JSON」一键切换。
- **双引擎交互入口闭环**：
  - 当任务处于 `running` 且 `engine === 'app-server'` 时，在详情底部提供紧凑纠偏输入条调用 `codex_job_steer`。
  - 当任务已结束且存在持久 `threadId`（非 `ephemeral`）时，在返工输入区提供次级按钮「从此分叉」调用 `codex_fork`。

## Capabilities

### New Capabilities
- `codex-console-pane-ux`: 对话侧栏（`aux_pane`）会话隔离感知与认领、按 `groupId`/`phase` 分组的紧凑任务切换、三层信息密度详情布局、三套结构化契约卡片视图以及 `steer`/`fork` 轻量交互入口。

### Modified Capabilities
<!-- 无现有 spec 需求破坏性变更；严格兼容 codex-console-auto-track 与 codex-console-timeline-verbosity -->

## Impact

- 后端：`plugins/codex-bridge/server/index.mjs`（`app_get_dashboard_state`、`app_bind_job_conversation`、`codex_fork` 元数据继承）
- 前端：`plugins/codex-bridge/ui/src/app.ts`、`plugins/codex-bridge/ui/src/styles.css` 及构建产物 `plugins/codex-bridge/ui/dist/index.html`
- 测试：`plugins/codex-bridge/tests/mcp-server.test.mjs`
