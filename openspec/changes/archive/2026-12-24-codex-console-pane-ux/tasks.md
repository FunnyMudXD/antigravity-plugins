## 1. 后端隔离感知、绑定工具与分叉继承

- [x] 1.1 在 `plugins/codex-bridge/server/index.mjs` 中修复 `codex_fork` 元数据继承：省略时自动从父任务继承 `conversationId`、`conversationTitle`、`projectName` 与 `groupId`
- [x] 1.2 扩展 `app_get_dashboard_state`：当按 `conversation_id` 查询时，额外返回轻量 `paneScopeMeta`（`otherRunningCount`、`unboundJobs`、`conversations`），严格不泄露其他对话任务明细
- [x] 1.3 新增仅 UI 可见工具 `app_bind_job_conversation`（复用 `jobStore.bindJobConversation`），仅允许认领无归属对话的任务，拒绝劫持已归属其他对话的任务

## 2. 前端数据模型与状态管理升级

- [x] 2.1 更新 `plugins/codex-bridge/ui/src/app.ts` 的 `JobItem` 类型定义，补齐 `engine`、`engineFallback`、`turnId`、`parentThreadId`、`kind: 'fork'` 及 `PaneScopeMeta` 状态字段
- [x] 2.2 更新 `computeDashboardSignature`、`refreshDashboardState` 与 `bindConversationScope`，接入 `paneScopeMeta` 同步与一键认领/关联会话动作

## 3. 侧栏隔离空状态与紧凑分组切换器

- [x] 3.1 重构对话侧栏（`aux_pane`）未绑定态与空状态视图：清晰区分「已绑定真实对话」与「未绑定临时会话」，展示未归属任务认领列表与已有对话快速关联入口
- [x] 3.2 将侧栏任务切换区重构为「紧凑聚焦条 + 可展开的按 `groupId` 分组迷你列表」，并在全局面板左侧任务队列同步增加 `groupId` 分组视觉标识

## 4. 详情三层信息布局、结构化卡片与双引擎交互

- [x] 4.1 重构任务详情头部为三层结构（主状态操作行、紧凑执行摘要条含 `engine`/`engineFallback`/`groupId`/`phase`/运行徽章/`parentThreadId` 可点击链路、默认收起的指令与完整元信息抽屉）
- [x] 4.2 实现 `review-findings`、`code-change`、`research-brief` 专用结构化卡片视图与「卡片 / 原始 JSON」切换，支持点击审查发现中的文件在 Antigravity 打开
- [x] 4.3 接入运行中纠偏（`codex_job_steer`，仅 `running` + `app-server`）与终态分叉（`codex_fork`，仅终态 + 非临时持久线程）交互，并完善 `patchMonitorInPlace` 局部更新防打断保护

## 5. 视觉样式优化、构建与自动化测试

- [x] 5.1 依据 `/ui-ux-pro-max` 极简瑞士网格与高密度操作台风格更新 `plugins/codex-bridge/ui/src/styles.css`（确保 375px~1440px 响应式、单行防溢出标签、4.5:1 对比度、焦点环与无障碍属性）
- [x] 5.2 运行 `npm run build:ui` 重新构建 `plugins/codex-bridge/ui/dist/index.html`
- [x] 5.3 在 `plugins/codex-bridge/tests/mcp-server.test.mjs` 中补充单元测试（`paneScopeMeta` 隔离防穿透、`app_bind_job_conversation` 认领与防劫持、`codex_fork` 继承 `conversationId`/`groupId`、构建产物包含关键新 UI 结构），运行 `npm test` 确认全部通过
