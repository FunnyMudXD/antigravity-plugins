## ADDED Requirements

### Requirement: 跨端同步按配置类型拆分二级子 Tab
「跨端同步」面板 SHALL 按配置类型拆分为「规则」「MCP」「技能」三个二级子 Tab，并记住用户上次选中的子 Tab（首次进入默认落在「规则」）。

#### Scenario: 目标按类型归类到对应子 Tab
- **WHEN** 用户打开「跨端同步」面板并依次切换「规则」「MCP」「技能」子 Tab
- **THEN** 「规则」子 Tab 仅展示 `kind` 为 `rules` 和 `rules_dir` 的目标，「MCP」子 Tab 仅展示 `kind` 为 `mcp` 的目标，「技能」子 Tab 仅展示 `kind` 为 `skills_dir` 的目标

#### Scenario: 记住上次选中的子 Tab
- **WHEN** 用户切换到「MCP」子 Tab 后重新打开或刷新面板
- **THEN** 面板自动恢复选中「MCP」子 Tab

### Requirement: 按当前分类预览并同步
每个子 Tab SHALL 提供「预览并同步已启用规则 / MCP / 技能」主按钮，仅作用于当前子 Tab 下已启用的目标，并在执行写入前先弹出 Dry-Run Diff 预览确认框。

#### Scenario: 仅预览并同步当前子 Tab 已启用目标
- **WHEN** 用户在「MCP」子 Tab 点击「预览并同步已启用 MCP」并确认执行
- **THEN** 系统仅展示并同步「MCP」分类下已启用的目标，不触发「规则」或「技能」分类下的任何写入操作

### Requirement: 分类级同步开关与前后端双重保护
系统 SHALL 为「规则」「MCP」「技能」三个分类各自提供持久化的同步开关；首次未配置时按各分类下是否存在已启用目标自动推导默认值；关闭后前后端均禁止对该分类执行同步写入。

#### Scenario: 首次未配置时自动推导默认值
- **WHEN** `settings.json` 中尚未保存 `syncCategories` 配置，且「规则」「MCP」存在已启用目标而「技能」全部停用
- **THEN** 系统自动推导为 `rules: true`、`mcp: true`、`skills: false`

#### Scenario: 关闭分类后前端禁用写入且过滤待同步徽章
- **WHEN** 用户关闭「规则」分类的同步开关
- **THEN** 「规则」分类的「预览并同步」主按钮与单卡片同步按钮变为禁用状态（保留只读「预览差异」与「配置」），且顶部「跨端同步」徽章不再计入「规则」分类的待同步目标

#### Scenario: 关闭分类后后端拒绝写入请求
- **WHEN** 客户端向 `/api/targets/sync` 提交属于已关闭分类的目标 ID
- **THEN** 后端拒绝写入该目标并返回明确提示分类已关闭的错误信息

### Requirement: 新建自定义目标自动预选当前子 Tab 类型
在任意跨端同步子 Tab 中点击「+ 自定义目标」时，系统 SHALL 自动将弹窗中的配置类型预选为当前子 Tab 对应的类型。

#### Scenario: 在技能子 Tab 新建自定义目标
- **WHEN** 用户在「技能」子 Tab 点击「+ 自定义目标」
- **THEN** 目标编辑弹窗中的「配置类型 (`kind`)」默认选中 `skills_dir`
