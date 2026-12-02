## 1. 后端分类模型与同步保护

- [x] 1.1 在 `linker.mjs` 中新增 `getTargetCategory`、`resolveSyncCategories` 与 `SYNC_CATEGORIES` 定义，并在 `inspectTarget` 返回结果中附带 `category` 字段
- [x] 1.2 扩展 `linker.mjs` 中的 `loadSettings` / `saveSettings`，支持读写 `syncCategories` 持久化配置
- [x] 1.3 更新 `main.mjs` 的 `/api/overview`、`/api/settings` 与 `/api/targets/sync`，返回解析后的 `syncCategories`，并在同步接口对已关闭分类执行后端拦截

## 2. 前端跨端同步子 Tab 与交互改造

- [x] 2.1 更新 `index.html` 与 `styles.css`，在「跨端同步」面板新增「规则 / MCP / 技能」二级子 Tab、分类同步开关及合并后的「预览并同步」工具栏
- [x] 2.2 更新 `app.js`，实现子 Tab 过滤、上次选中状态记忆（`localStorage`）、分类开关持久化、徽章统计过滤、关闭分类时的按钮禁用以及新建目标自动预选 `kind`

## 3. 测试与验收

- [x] 3.1 在 `tests/linker.test.mjs` 中补充分类归属、首次默认值自动推导、持久化读写及同步拦截的单元测试
- [x] 3.2 运行 `customization-manager` 全部测试并确认通过
