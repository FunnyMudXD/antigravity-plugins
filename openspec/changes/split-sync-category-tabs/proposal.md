## Why

目前 `customization-manager` 插件的「跨端同步」面板将规则（`rules`/`rules_dir`）、MCP（`mcp`）和技能（`skills_dir`）目标混排在同一个列表里，并且顶部「一键同步已启用」会跨分类一次性写入所有启用的目标。对于同时使用其他全局技能或约束管理工具的用户，这种混合视图和全局一键同步容易误覆盖由外部工具托管的配置文件，产生冲突。

## What Changes

- 将「跨端同步」面板拆分为三个二级子 Tab：**规则**（`rules` + `rules_dir`）、**MCP**（`mcp`）、**技能**（`skills_dir`），并记住用户上次选中的子 Tab（首次默认落在「规则」）。
- 取消全局「一键同步已启用」和分开的「预览全部差异」按钮，改为每个子 Tab 独立的**「预览并同步已启用规则 / MCP / 技能」**主按钮，统一先弹出当前分类的 Dry-Run Diff 预览，确认后再执行写入。
- 为每个分类新增持久化的**「本分类同步」托管开关**（保存在 `settings.json` 的 `syncCategories` 字段）：
  - 首次未手动配置时，按各分类下当前目标是否至少有一个 `enabled: true` 自动推导默认值。
  - 关闭某分类后，前端禁用该分类的批量同步和单卡片写入按钮（保留只读「预览差异」与「配置」），且顶部「跨端同步」徽章不再统计已关闭分类的待同步项；后端 `/api/targets/sync` 同步拦截已关闭分类的写入请求。
- 保持现有内置目标清单不变；在任意子 Tab 中点击「+ 自定义目标」时，自动预选当前子 Tab 对应的 `kind`。

## Capabilities

### New Capabilities
- `sync-category-tabs`: 「跨端同步」按规则 / MCP / 技能分 Tab 展示、分类托管开关（前后端双重保护）以及分分类预览并同步的交互能力。

### Modified Capabilities
<!-- 当前仓库尚无既有 specs，无需修改既有能力规格 -->

## Impact

- 后端配置与同步引擎：`plugins/customization-manager/sidecars/manager_ui/lib/linker.mjs`、`plugins/customization-manager/sidecars/manager_ui/main.mjs`
- 前端面板与样式：`plugins/customization-manager/sidecars/manager_ui/index.html`、`plugins/customization-manager/sidecars/manager_ui/app.js`、`plugins/customization-manager/sidecars/manager_ui/styles.css`
- 单元测试：`plugins/customization-manager/tests/linker.test.mjs`
