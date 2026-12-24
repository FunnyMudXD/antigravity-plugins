## ADDED Requirements

### Requirement: 侧栏会话隔离感知与未归属任务显式认领
当对话侧栏（`aux_pane`）通过 `app_get_dashboard_state` 按 `conversation_id` 拉取任务时，后端 SHALL 严格只返回属于该对话及合法 `bound_job_ids` 的任务，同时在 `structuredContent.paneScopeMeta` 中返回轻量隔离感知摘要（`otherRunningCount`、`unboundJobs` 未归属任务摘要、`conversations` 已有对话摘要）。前端在侧栏当前对话列表为空或处于临时 `pane_xxx` 会话时，SHALL 展示隔离状态提示与可操作的认领/关联入口；通过 `app_bind_job_conversation` 仅允许认领无归属对话（`conversationId` 为空）的任务，严禁劫持已归属其他对话的任务。

#### Scenario: 侧栏未绑定状态下感知并认领未归属任务
- **WHEN** 用户手动重开右侧边栏导致生成临时 `pane_xxx` 会话，且后端存在 1 条未填写 `conversationId` 的任务 `job_unbound`
- **THEN** 侧栏主任务列表仍为空（不自动穿透），空状态卡片提示存在 1 条未归属任务并提供「认领到当前侧栏」按钮；用户点击认领后调用 `app_bind_job_conversation` 将其绑定到当前侧栏会话，随后立即可在监工页查看该任务

#### Scenario: 拒绝通过绑定接口劫持其他对话的任务
- **WHEN** 调用 `app_bind_job_conversation(job_id: "job_other", conversation_id: "pane_1")` 且 `job_other` 已归属 `conversationId: "conv-other"`
- **THEN** 服务端拒绝修改并返回错误结果，`job_other` 的原有 `conversationId` 保持不变

#### Scenario: 侧栏主动关联已有对话会话
- **WHEN** 侧栏处于临时 `pane_xxx` 空状态且后端存在已有真实对话会话 `conv-1`
- **THEN** 用户可在空状态卡片点击关联 `conv-1`，侧栏将 `activeConversationId` 绑定为 `conv-1` 并仅展示 `conv-1` 下的任务

### Requirement: 未归属任务安全删除与一键清理
后端 `app_delete_job` 与 `JobStore.deleteJob` SHALL 支持 `unbound_only: true` 过滤选项：仅允许删除 `status !== "running"` 且 `conversationId` 为空的未归属任务，拒绝删除任何已归属对话的任务或运行中任务。前端侧栏未归属任务列表中 SHALL 为已结束任务提供单条删除按钮与「清空已结束」批量清理入口。

#### Scenario: 侧栏单删与批量清理未归属任务且不波及已归属对话
- **WHEN** 后端同时存在已归属 `conv-safe` 的任务与 2 条已结束未归属任务，前端调用 `app_delete_job(job_id: "ALL_FINISHED", unbound_only: true)`
- **THEN** 仅 2 条未归属历史任务被删除，`conv-safe` 的任务完整保留

### Requirement: 全视口锁定与分区独立滚动布局
指挥台前端在全局视图（`data-surface="global"`）与对话侧栏（`data-surface="pane"`）下 SHALL 将根壳层锁定在 `100vh` 内，宽屏与中屏网格显式设置 `grid-template-rows: minmax(0, 1fr)`，使任务队列与任务详情在各自卡片内独立滚动，避免长列表撑高整页产生双层滚动条。

#### Scenario: 全局面板任务队列增多时不撑高整页高度
- **WHEN** 左侧全局总指挥台在宽屏或中屏窗口下加载数十条任务记录
- **THEN** 顶栏与状态条保持固定，仅左侧任务队列与右侧任务详情在各自滚动容器内局部滚动，页面外层不出现整页滚动条

### Requirement: codex_fork 自动继承父任务会话与分组上下文
当调用 `codex_fork` 创建分叉任务且未显式传入 `conversation_id`、`conversation_title`、`project_name` 或 `group_id` 时，服务端 SHALL 自动从父任务记录继承对应的非空字段，确保分叉任务在对话侧栏与分组视图中不掉单。

#### Scenario: 未传 conversation_id 时分叉任务自动留在当前对话侧栏
- **WHEN** 任务 `job_parent` 归属 `conversationId: "conv-1"` 且 `groupId: "grp-a"`，随后调用 `codex_fork(job_id: "job_parent", prompt: "尝试方案 B")` 且省略 `conversation_id` 与 `group_id`
- **THEN** 新创建的分叉任务自动继承 `conversationId: "conv-1"` 与 `groupId: "grp-a"`，并保留 `parentThreadId`

### Requirement: 侧栏紧凑分组切换器与全局分组视觉标识
对话侧栏（`aux_pane`）的任务监工页 SHALL 用「紧凑聚焦条 + 可展开的分组迷你列表」替代单一原生 `<select>`：收起态仅占单行并显示当前任务状态与本对话运行中计数；展开态按 `groupId` 分组展示每条任务的状态点、`phase`/`kind`、耗时与提示词摘要。全局面板（`global`）任务队列 SHALL 同步提供 `groupId` 视觉分组标识。

#### Scenario: 同对话多阶段并发任务在侧栏按 groupId 展开切换
- **WHEN** 当前对话存在同属 `groupId: "refactor-ui"` 的 2 条任务（`phase: "backend"` 与 `phase: "frontend"`），用户点击侧栏顶部聚焦条展开任务列表
- **THEN** 迷你列表在 `refactor-ui` 分组标题下依次展示 2 条任务的状态点、阶段名与摘要；点击切换后更新详情并自动收起列表

### Requirement: 监工详情三层信息层级与双引擎/链路元信息呈现
任务监工详情卡片 SHALL 采用三层信息结构：
1. 主状态与操作行：展示主状态徽章、耗时、异常告警（停滞/空改动/已回滚）与终止/回滚操作按钮；
2. 紧凑执行摘要条：展示 `engine`（`app-server` / `exec`，触发 `engineFallback` 时标明降级）、`groupId` / `phase`、`sandbox`（含 Worktree）、工作目录短名、既有运行模式徽章（`精简模式`/`精简回退`、`临时会话`、`同步转后台`），以及存在 `parentThreadId` 时的会话链路标识（若父任务在当前可见列表中则支持点击跳转）；
3. 渐进披露抽屉：将长指令 `prompt`、完整路径、`threadId`/`turnId`、技能与规则清单收敛至可折叠抽屉（侧栏默认收起并展示指令单行预览）。

#### Scenario: 详情摘要条清晰展示引擎降级与分叉链路
- **WHEN** 任务 `job_child` 以 `engine: "exec"`、`engineFallback: true`、`parentThreadId: "th_parent"` 运行
- **THEN** 详情执行摘要条显示 `exec（已降级）` 以及指向 `th_parent` 的分叉链路标识；若父任务在当前列表中，点击链路标识直接切换到父任务详情

### Requirement: 内置结构化契约专用卡片视图与原始 JSON 切换
当任务包含非空 `structuredResult` 时，监工详情页 SHALL 对内置三套契约提供专用结构化卡片视图，并在卡片头部提供「卡片 / 原始 JSON」切换按钮：
- `review-findings`：展示 `overallVerdict` 语义徽章、`summary` 以及按严重级别（`high` / `medium` / `low`）标识的问题卡片，文件路径与行号支持点击打开；
- `code-change`：展示落盘状态（`applied`）、改动摘要、修改区域、验证命令与风险列表；
- `research-brief`：展示核心结论、可点击证据文件与开放问题列表。

#### Scenario: 结构化代码审查结果以分级卡片渲染并支持切回 JSON
- **WHEN** 某审查任务返回 `schemaPreset: "review-findings"` 且包含 2 条不同严重级别的问题
- **THEN** 详情页默认以审查卡片展示总体结论与 2 条分级问题，点击问题中的文件名可触发在 Antigravity 打开文件，点击「原始 JSON」可切换查看格式化 JSON

### Requirement: 双引擎监工交互闭环（运行中纠偏与终态分叉）
任务监工详情页 SHALL 根据任务实时状态提供双引擎专属交互入口：
- 当 `status === "running"` 且 `engine === "app-server"` 时，展示紧凑纠偏输入条与「发送纠偏」按钮，提交后调用 `codex_job_steer`；
- 当 `status !== "running"` 且任务具备持久 `threadId`（`!ephemeral`）时，在返工输入区提供「从此分叉」次级按钮，提交后调用 `codex_fork` 并自动聚焦新创建的分叉任务。

#### Scenario: 对运行中的 app-server 任务发送中途纠偏
- **WHEN** 选中任务处于 `running` 状态且 `engine === "app-server"`，用户在纠偏输入框输入指示并点击「发送纠偏」
- **THEN** 前端调用 `codex_job_steer(job_id, prompt)`，成功后清空输入框并提示已发送纠偏指令
