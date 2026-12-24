## Context

`codex-bridge` 插件已具备双引擎底座（`app-server` / `exec`）、分组与阶段元数据（`groupId` / `phase`）、中途纠偏（`codex_job_steer`）、会话分叉（`codex_fork`）以及三套结构化契约（`review-findings` / `code-change` / `research-brief`）。当前指挥台前端由无框架 TypeScript 单文件（`ui/src/app.ts` + `ui/src/styles.css`）构建为 MCP App 单文件 HTML，同时服务于右侧对话侧栏（`data-surface="pane"`）与左侧全屏全局视图（`data-surface="global"`）。

本次改版依据 `/ui-ux-pro-max` 的极简瑞士网格（Minimalism & Swiss Style）与高密度开发者操作台准则，重点解决侧栏会话隔离未绑定态空屏、多任务切换效率低、详情头部信息拥挤以及结构化输出可读性差的问题。

## Goals / Non-Goals

**Goals:**
- 在严格守住对话侧栏“绝不静默穿透其他对话任务”红线的前提下，让未绑定态（`pane_xxx`）与空状态可感知未归属任务和活跃会话，并支持一键认领或绑定。
- 补齐 `codex_fork` 后端元数据继承（`conversationId` / `conversationTitle` / `projectName` / `groupId`），杜绝分叉任务在侧栏掉单。
- 将侧栏多任务切换升级为「紧凑聚焦条 + 可展开的分组迷你列表」，支持按 `groupId` 分组并直观展示 `phase`、运行状态点与摘要。
- 将详情顶部重构为三层信息层级（主状态操作行 / 紧凑执行摘要条 / 可折叠指令与完整元信息抽屉），完整呈现 `engine`、`engineFallback`、`groupId`/`phase`、`parentThreadId` 链路与既有运行徽章。
- 为 `review-findings`、`code-change`、`research-brief` 提供专用结构化卡片视图并支持与原始 JSON 一键切换。
- 接入 `codex_job_steer`（`running` + `app-server`）与 `codex_fork`（终态 + 持久 `threadId`）两个轻量交互入口。

**Non-Goals:**
- 不引入外部前端框架或外链字体/图标（严格遵守 MCP App 单文件 CSP 规范）。
- 不改动顶部 5 小时 / 7 天周用量卡片与状态概览条既有布局。
- 不破坏已归档的 `codex-console-auto-track`（自动追踪新任务与手动防抢焦点）与 `codex-console-timeline-verbosity`（时间线三档详略与运行徽章）规格。
- 不改动 `customization-manager` 及 `openspec/changes/split-sync-category-tabs`。

## Decisions

### 1. 隔离感知摘要（`paneScopeMeta`）与显式绑定工具（`app_bind_job_conversation`）
- **决策**：当 `app_get_dashboard_state` 收到 `conversation_id`（即侧栏请求）时，除返回严格过滤后的 `jobs` 外，额外返回轻量 `paneScopeMeta`：
  - `otherRunningCount`: 其他对话正在运行的任务数量（仅数字，不暴露其他对话提示词与代码细节）；
  - `unboundJobs`: 最多 8 条无 `conversationId` 的未归属任务轻量摘要（`id`, `status`, `kind`, `phase`, `groupId`, `cwd`, `elapsedSec`, `promptPreview`）；
  - `conversations`: 最多 8 个已有真实 `conversationId` 的会话摘要（`conversationId`, `conversationTitle`, `runningCount`, `totalCount`, `latestUpdatedAt`），仅在用户手动切换/绑定会话时供选择。
- **决策**：新增仅 UI 可见的工具 `app_bind_job_conversation(job_id, conversation_id, conversation_title?)`，仅允许为当前**尚未归属任何对话**（`!job.conversationId`）的任务补绑 `conversationId`，严禁抢占已归属其他对话的任务，从而在服务端层面对跨对话穿透做硬性防护。

### 2. `codex_fork` 继承父任务会话与分组上下文
- **决策**：在 `server/index.mjs` 处理 `codex_fork` 时，通过 `resolveForkParent` 返回的父任务或 `jobStore.findJobByThreadId(parent.parentThreadId)` 查找父任务记录；当调用方未显式传入 `conversation_id` / `conversation_title` / `project_name` / `group_id` 时，自动继承父任务的对应字段。

### 3. 侧栏紧凑分组切换器与全局分组视觉标识
- **决策**：在 `data-surface="pane"` 下，用 `pane-job-switcher` 替换原有 `<select>`：
  - 收起态：单行紧凑聚焦条，左侧显示当前任务状态点 + 标题/阶段摘要，右侧显示本对话计数徽章（如 `1 运行中 · 4 条`）、展开箭头、刷新和清空按钮；
  - 展开态：限高可滚动（`max-height: 240px`）的紧凑列表，按 `groupId` 分组（无 `groupId` 的归入「独立任务」或直接按时间倒序展示），每行展示状态点、`phase`/`kind` 标签、引擎标识、耗时与单行截断提示词。点击某项后切换选中并自动收起，同时遵守 `userLockedSelection` 防抢焦点规则。
- **决策**：在全局面板（`data-surface="global"`）左侧任务队列中，保留项目筛选器，同时在队列卡片和相邻同组任务上增加清晰的 `groupId` 分组头/左侧色条标识。

### 4. 详情三层信息架构（瑞士网格高密度风格）
- **决策**：
  - **第一层（主状态与操作行）**：任务 ID + 状态徽章（含耗时）+ 异常告警徽章（`疑似停滞` / `空改动` / `已回滚`）+ 主操作按钮（`终止任务` / `回滚本次改动`）。
  - **第二层（紧凑执行摘要条）**：采用紧凑标签网格展示 `engine`（`app-server` / `exec`，`engineFallback` 时标 `自动降级`）、`groupId` / `phase`、`sandbox`（含 Worktree）、工作目录短名，以及既有的运行模式徽章（`精简模式`/`精简回退`、`临时会话`、`同步转后台`）；若存在 `parentThreadId`，渲染可点击的链路芯片（若同列表存在 `threadId === parentThreadId` 的父任务则支持点击跳转，否则显示短 ID 与悬停完整 ID）。
  - **第三层（渐进披露抽屉）**：将 `prompt` 指令、完整目录路径、`threadId`/`turnId`、技能与规则清单整合进紧凑折叠区（侧栏默认收起，单行展示提示词前 48 字预览，点击展开；用户展开/收起状态在轮询期间保持记忆）。

### 5. 结构化结果卡片视图与双引擎交互闭环
- **决策**：为 `structuredResult` 增加格式识别器（优先匹配 `schemaPreset`，缺省时按特征字段安全推断）：
  - `review-findings`：渲染 `overallVerdict` 结论条 + `summary` + 按 `high`/`medium`/`low` 语义色标示的问题卡片列表，文件与行号渲染为可点击的 `data-open-file` 按钮；
  - `code-change`：渲染落盘状态徽章 + 摘要 + 修改区域/验证命令/风险三块紧凑列表；
  - `research-brief`：渲染核心结论 + 可点击证据文件 + 开放问题列表；
  - 右上角提供「卡片 / JSON」切换按钮，状态保存在 `state.structuredJsonModes` 中，轮询局部刷新时保持不变。
- **决策**：在详情底部动态区：
  - `status === 'running' && engine === 'app-server'`：渲染单行纠偏输入框与「发送纠偏」按钮，调用 `codex_job_steer`；
  - `status !== 'running'`：保留返工输入框与「继续返工」按钮，当 `!ephemeral && threadId` 时并排提供「从此分叉」次按钮调用 `codex_fork`，成功创建分叉任务后自动切换到新任务并刷新。

## Risks / Trade-offs

- **轮询局部刷新（`patchMonitorInPlace`）与新增动态元素同步**：
  - 纠偏输入框（`#in-steer`）与返工输入框（`#in-resume`）在轮询期间如果用户正在输入，必须跳过覆盖动态区（与现有 `isTypingResume` 逻辑一致，扩展为 `isTypingInlineAction`）。
  - 结构化卡片与原始 JSON 的切换状态需要写入 `state` 并在 `patchMonitorInPlace` 中保持一致。
- **侧栏 `pane_xxx` 自动绑定与既有自动追踪兼容**：
  - 当用户手动认领了某条未归属任务（将其绑定到当前 `pane_xxx`），或手动关联到了某个真实 `conversationId` 时，需要同步重置 `knownConversationJobIds` / `lastDashboardSignature` 并立即刷新，使 `codex-console-auto-track` 规则继续无缝工作。
