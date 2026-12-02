## Context

`customization-manager` 插件的 Sidecar UI 使用无构建原生的 HTML/CSS/JS（[index.html](file:///d:/AAA_Wrok/AiCoder/antigravity-plugins/plugins/customization-manager/sidecars/manager_ui/index.html)、[app.js](file:///d:/AAA_Wrok/AiCoder/antigravity-plugins/plugins/customization-manager/sidecars/manager_ui/app.js)、[styles.css](file:///d:/AAA_Wrok/AiCoder/antigravity-plugins/plugins/customization-manager/sidecars/manager_ui/styles.css)）以及 Node ESM 后端（[main.mjs](file:///d:/AAA_Wrok/AiCoder/antigravity-plugins/plugins/customization-manager/sidecars/manager_ui/main.mjs)、[linker.mjs](file:///d:/AAA_Wrok/AiCoder/antigravity-plugins/plugins/customization-manager/sidecars/manager_ui/lib/linker.mjs)）。

当前所有跨端同步目标都存储在 `targets-registry.json` 中，通过 `kind` 字段区分配置类型（`rules`、`rules_dir`、`mcp`、`skills_dir`），但在前端「跨端同步」面板中被混排在一起，且批量操作按钮直接对全部已启用目标生效，容易误覆盖其他全局工具管理的配置。

## Goals / Non-Goals

**Goals:**
- 将「跨端同步」面板拆分为「规则」「MCP」「技能」三个二级子 Tab，隔离展示与批量同步作用域。
- 合并批量「预览差异」与「一键同步」为「预览并同步已启用 XX」，统一经 Dry-Run Diff 预览确认后写入。
- 引入分类级同步开关（`syncCategories`），在前后端同时阻止已关闭分类的写入操作，并在徽章统计中过滤已关闭分类。
- 记住上次选中的子 Tab，并在新建自定义目标时自动预选当前子 Tab 的 `kind`。

**Non-Goals:**
- 不新增或删除内置默认目标清单（保持 `buildDefaultTargets()` 现有 11 个目标不变）。
- 不改造规则编辑、MCP 编辑、Hooks 或盘点等其他主 Tab 的功能逻辑。

## Decisions

### 1. 分类映射规则（`getTargetCategory`）
在 `linker.mjs` 中提供统一的分类归属函数 `getTargetCategory(target)`：
- `kind === 'mcp'` → `'mcp'`
- `kind === 'skills_dir'` → `'skills'`
- `kind === 'rules' || kind === 'rules_dir'` 或其他兜底 → `'rules'`

前端与后端共用同一映射逻辑（后端在 `inspectTarget` 返回的结果中附带 `category` 字段，避免前后端映射漂移）。

### 2. 分类开关持久化与首次自动推导（`resolveSyncCategories`）
- 在 `settings.json` 中增加可选字段 `syncCategories: { rules?: boolean, mcp?: boolean, skills?: boolean }`。
- `loadSettings()` 保留原始 `syncCategories`（仅保留显式设置为布尔值的键），而 `resolveSyncCategories(settings, targets)` 负责计算最终生效的 `{ rules, mcp, skills }`：
  - 若某分类在 `settings.syncCategories` 中已有布尔值，直接使用该值。
  - 若未配置，则推导为 `targets.some(t => getTargetCategory(t) === cat && t.enabled)`。
- `/api/overview` 返回 `settings.syncCategories`（已解析的完整三键布尔对象），`/api/settings` 支持增量合并 `syncCategories` 并写入 `settings.json`。

### 3. 后端同步防线
- `/api/targets/sync` 在执行 `applyTarget` 前，按 `resolveSyncCategories(settings, targets)` 检查目标所属分类：
  - 当传入显式 `ids` 且包含已关闭分类的目标时，拒绝写入该目标并返回清晰的中文错误提示（例如「分类「技能」已关闭同步，请在对应页签开启后再试」）。
  - 当未传入 `ids`（兜底调用）时，仅选择既 `enabled: true` 又所属分类已开启的目标；若同时传入 `category` 参数，则进一步限制在该分类内。
- `/api/targets/preview` 保持只读可用，允许用户在分类关闭时依然通过单卡片「预览差异」查看与主源的差异。

### 4. 前端交互与防误触设计
- 二级子 Tab 选中态保存在 `localStorage['agy_cm_sync_subtab']`，默认值 `'rules'`。
- 工具栏展示：当前分类状态摘要 + 「本分类同步」开关 + 「预览并同步已启用 规则/MCP/技能」主按钮 + 「+ 自定义目标」按钮。
- 分类关闭时：
  - 主按钮与该分类下每张卡片的「立即同步 / 建立链接」按钮均设为 `disabled`。
  - 顶部「跨端同步」Tab 的徽章只统计**分类已开启且目标已启用**的待同步数量。
  - 子 Tab 上的徽章在分类关闭时显示「已关闭」，开启时显示待同步数或已启用数。

## Risks / Trade-offs

- [风险] 老用户的 `settings.json` 不含 `syncCategories` 字段 → [缓解] 通过 `resolveSyncCategories` 按现有目标启用状态自动推导，不会破坏现有用户的规则/MCP 同步状态，同时自动将全停用的「技能」推导为关闭。
- [风险] 用户在 Diff 预览弹窗中同时看到当前分类下无需更改的目标 → [缓解] 沿用现有 Diff 预览展示逻辑，并在主按钮点击前先检查当前分类是否有已启用的非主源目标，没有时直接给出 Toast 提示。
