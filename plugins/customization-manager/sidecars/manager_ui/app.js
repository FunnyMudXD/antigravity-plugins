(() => {
  const $ = (id) => document.getElementById(id);

  /** 跨端同步二级子 Tab 元信息与默认新建类型 */
  const SYNC_CAT_META = {
    rules: { label: '规则', defaultKind: 'rules' },
    mcp: { label: 'MCP', defaultKind: 'mcp' },
    skills: { label: '技能', defaultKind: 'skills_dir' },
  };
  const SYNC_SUBTAB_STORAGE_KEY = 'agy_cm_sync_subtab';

  /**
   * 从本地存储读取上次选中的跨端同步子 Tab，无效值回退为 rules
   * @returns {'rules'|'mcp'|'skills'} 选中的分类标识
   */
  function loadSavedSyncCat() {
    try {
      const saved = window.localStorage?.getItem(SYNC_SUBTAB_STORAGE_KEY);
      if (saved && SYNC_CAT_META[saved]) return saved;
    } catch {
      // 忽略本地存储不可用异常
    }
    return 'rules';
  }

  /**
   * 持久化当前选中的跨端同步子 Tab
   * @param {'rules'|'mcp'|'skills'} cat 分类标识
   */
  function saveSyncCat(cat) {
    try {
      window.localStorage?.setItem(SYNC_SUBTAB_STORAGE_KEY, cat);
    } catch {
      // 忽略本地存储不可用异常
    }
  }

  /**
   * 获取目标所属的跨端同步分类
   * @param {object} target 同步目标对象
   * @returns {'rules'|'mcp'|'skills'} 分类标识
   */
  function getTargetCategory(target) {
    if (target?.category && SYNC_CAT_META[target.category]) return target.category;
    if (target?.kind === 'mcp') return 'mcp';
    if (target?.kind === 'skills_dir') return 'skills';
    return 'rules';
  }

  /**
   * 获取当前解析后的三类同步开关状态
   * @returns {{ rules: boolean, mcp: boolean, skills: boolean }} 分类开关状态
   */
  function getSyncCategories() {
    const raw = state.overview?.settings?.syncCategories || {};
    return {
      rules: raw.rules !== false,
      mcp: raw.mcp !== false,
      skills: raw.skills !== false,
    };
  }

  const state = {
    activeTab: 'rules',
    activeSyncCat: loadSavedSyncCat(),
    overview: null,
    inventory: null,
    mcpVerify: {},
    mcpVerifyPending: {},
    mcpVerifyAllPending: false,
    toastTimer: null,
  };

  // ---------- Host theme sync ----------
  function syncScheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #14171d)';
    document.documentElement.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    const nums = (c.match(/[\d.]+/g) || []).map(Number);
    if (nums.length < 3) return;
    const scale = c.startsWith('color(') ? 1 : 255;
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale);
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const theme = lum < 0.5 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme;
    }
  }
  syncScheme();
  new MutationObserver(syncScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style', 'class'],
  });

  // ---------- HTTP helpers ----------
  async function apiGet(path) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(path, { method: 'GET' });
    if (!res.ok) throw new Error(`${path}: ${res.status}`);
    return res.json();
  }

  async function apiPost(path, body = {}) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path}: ${res.status}`);
    return res.json();
  }

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));

  function showToast(msg, type = 'ok') {
    const el = $('toast');
    el.textContent = msg;
    el.className = `toast ${type}`;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.classList.add('hidden');
    }, 3400);
  }

  // ---------- Modal helpers ----------
  function openModal(title, bodyHtml, footButtons = []) {
    $('modal-title').textContent = title;
    $('modal-body').innerHTML = bodyHtml;
    const foot = $('modal-foot');
    foot.innerHTML = '';
    for (const btnCfg of footButtons) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = btnCfg.className || 'btn';
      btn.textContent = btnCfg.label;
      btn.addEventListener('click', btnCfg.onClick);
      foot.appendChild(btn);
    }
    $('modal-backdrop').classList.remove('hidden');
  }

  function closeModal() {
    $('modal-backdrop').classList.add('hidden');
    $('modal-body').innerHTML = '';
    $('modal-foot').innerHTML = '';
  }

  $('modal-close').addEventListener('click', closeModal);
  $('modal-backdrop').addEventListener('click', (e) => {
    if (e.target === $('modal-backdrop')) closeModal();
  });

  // ---------- Load & render ----------
  async function refreshAll() {
    try {
      const ov = await apiGet('/api/overview');
      if (!ov.ok) throw new Error(ov.error || '加载失败');
      state.overview = ov;
      renderHeaderAndSelectors();
      renderRules();
      renderMcp();
      renderClients();
      renderHooks();
      renderSkillsAndInventory();
    } catch (err) {
      showToast(err.message || '刷新失败', 'err');
    }
  }

  async function loadInventory() {
    try {
      const inv = await apiGet('/api/inventory');
      state.inventory = inv;
      renderSkillsAndInventory();
    } catch {
      // ignore
    }
  }

  function renderHeaderAndSelectors() {
    const ov = state.overview;
    if (!ov) return;
    $('input-master-dir').value = ov.settings.masterDir || '';
    $('input-workspace-dir').value = ov.settings.activeWorkspace || '';

    $('badge-rules').textContent = String(ov.rules.items.length);
    $('badge-mcp').textContent = String(ov.mcp.items.length);
    const syncCategories = getSyncCategories();
    // 顶部徽章仅统计已开启分类下的待同步或已启用目标，避免外部托管分类干扰视线
    const activeCatTargets = ov.targets.filter((t) => syncCategories[getTargetCategory(t)]);
    const drifted = activeCatTargets.filter(
      (t) => t.enabled && !t.isMasterSelf && (t.status === 'drifted' || t.status === 'missing' || t.status === 'broken_link'),
    ).length;
    $('badge-clients').textContent = drifted > 0
      ? `${drifted} 待同步`
      : String(activeCatTargets.filter((t) => t.enabled).length);

    const ruleTplSel = $('select-rule-template');
    ruleTplSel.innerHTML = '<option value="">套用预设模板…</option>' +
      ov.templates.rules.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('');

    const mcpTplSel = $('select-mcp-template');
    mcpTplSel.innerHTML = '<option value="">套用 MCP 示例…</option>' +
      ov.templates.mcp.map((t) => `<option value="${esc(t.id)}">${esc(t.name)} — ${esc(t.description)}</option>`).join('');
  }

  // ---------- RULES TAB ----------
  function renderRules() {
    const { items, budget } = state.overview.rules;
    const pct = Math.min(100, Math.round((budget.alwaysOnTokens / budget.tokenBudget) * 100));
    $('budget-text').textContent = `${budget.alwaysOnTokens.toLocaleString()} / ${budget.tokenBudget.toLocaleString()} tok (${pct}%)`;
    const fill = $('budget-fill');
    fill.style.width = `${pct}%`;
    fill.className = `progress-fill ${pct > 100 ? 'bad' : pct > 80 ? 'warn' : ''}`;

    const container = $('rules-list');
    if (!items.length) {
      container.innerHTML = '<div class="empty-box">当前还没有规则文件，点击上方「+ 新建规则」或选择预设模板开始。</div>';
      return;
    }

    container.innerHTML = items.map((r) => {
      const trigTone = r.trigger === 'always_on' ? 'accent' : r.trigger === 'glob' ? 'good' : 'pill';
      const bytesPill = r.overByteLimit
        ? `<span class="pill bad">超限 ${(r.expandedBytes / 1024).toFixed(1)} KB / 24 KB</span>`
        : `<span class="pill">${(r.expandedBytes / 1024).toFixed(1)} KB · ~${r.tokens} tok</span>`;
      const scopePill = r.scope === 'workspace' ? '<span class="pill warn">工作区</span>' : '<span class="pill">全局主源</span>';
      const linkPill = r.isHardLinked ? '<span class="pill good">HardLink</span>' : r.isSymlink ? '<span class="pill good">Symlink</span>' : '';
      return `
        <article class="card">
          <div class="card-head">
            <div class="card-title-wrap">
              <div class="card-title">${esc(r.fileName)}</div>
              <div class="card-sub mono">${esc(r.path)}</div>
            </div>
            <div class="badges">
              ${scopePill}
              <span class="pill ${trigTone}">${esc(r.trigger)}</span>
            </div>
          </div>
          <div class="badges">
            ${bytesPill}
            ${linkPill}
            ${r.globs ? `<span class="pill mono">${esc(r.globs)}</span>` : ''}
            ${r.hasBackup ? '<span class="pill">有 .bak 备份</span>' : ''}
          </div>
          ${r.description ? `<div class="muted" style="font-size:11px">${esc(r.description)}</div>` : ''}
          <div class="card-actions">
            <button class="btn btn-xs btn-edit-rule" data-id="${esc(r.id)}" type="button">编辑</button>
            ${r.hasBackup ? `<button class="btn btn-xs btn-rollback-rule" data-path="${esc(r.path)}" type="button">回滚 .bak</button>` : ''}
            <button class="btn btn-xs btn-danger btn-del-rule" data-path="${esc(r.path)}" data-name="${esc(r.fileName)}" type="button">删除</button>
          </div>
        </article>`;
    }).join('');

    container.querySelectorAll('.btn-edit-rule').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rule = items.find((x) => x.id === btn.dataset.id);
        if (rule) openRuleEditor(rule);
      });
    });
    container.querySelectorAll('.btn-rollback-rule').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await apiPost('/api/rules/rollback', { path: btn.dataset.path });
        if (res.ok) {
          showToast('已从 .bak 恢复规则文件');
          refreshAll();
        } else {
          showToast(res.error || '回滚失败', 'err');
        }
      });
    });
    container.querySelectorAll('.btn-del-rule').forEach((btn) => {
      btn.addEventListener('click', () => {
        openModal('确认删除规则', `<p>确定要删除 <code class="mono">${esc(btn.dataset.name)}</code> 吗？系统会先保留 <code>.bak</code> 备份。</p>`, [
          { label: '取消', className: 'btn', onClick: closeModal },
          {
            label: '确认删除',
            className: 'btn btn-danger',
            onClick: async () => {
              const res = await apiPost('/api/rules/delete', { path: btn.dataset.path });
              closeModal();
              if (res.ok) {
                showToast('规则已删除（已留存 .bak）');
                refreshAll();
              } else {
                showToast(res.error || '删除失败', 'err');
              }
            },
          },
        ]);
      });
    });
  }

  function openRuleEditor(rule = null, tpl = null) {
    const isNew = !rule;
    const hasWs = Boolean(state.overview?.settings?.activeWorkspace);
    const initial = tpl || rule || {
      scope: 'master',
      isStandalone: false,
      fileName: 'custom-rule.md',
      trigger: 'always_on',
      description: '',
      globs: '',
      body: '',
      path: '',
    };

    const html = `
      ${isNew ? `
        <div class="field">
          <label>作用域</label>
          <select id="f-rule-scope" class="select">
            <option value="master" ${initial.scope !== 'workspace' ? 'selected' : ''}>全局主源 (${esc(state.overview.settings.masterDir)})</option>
            ${hasWs ? `<option value="workspace" ${initial.scope === 'workspace' ? 'selected' : ''}>项目工作区 (${esc(state.overview.settings.activeWorkspace)})</option>` : ''}
          </select>
        </div>
        <div class="field">
          <label>规则形态</label>
          <select id="f-rule-kind" class="select">
            <option value="modular" ${!initial.isStandalone ? 'selected' : ''}>模块化规则（rules/*.md，支持自定义文件名与 4 种触发方式）</option>
            <option value="standalone" ${initial.isStandalone ? 'selected' : ''}>常驻根文件（仅限 GEMINI.md / AGENTS.md，无 frontmatter）</option>
          </select>
        </div>
        <div id="wrap-rule-filename-text" class="field ${initial.isStandalone ? 'hidden' : ''}">
          <label>文件名（保存至 rules/ 目录，支持中文）</label>
          <input id="f-rule-filename" class="input mono" type="text" value="${esc(initial.isStandalone ? 'custom-rule.md' : (initial.fileName || 'custom-rule.md'))}" placeholder="例如 中文代码注释规范.md">
        </div>
        <div id="wrap-rule-filename-root" class="field ${initial.isStandalone ? '' : 'hidden'}">
          <label>根文件名（Antigravity 仅自动识别这两个固定文件名）</label>
          <select id="f-rule-rootname" class="select mono">
            <option value="GEMINI.md" ${initial.fileName !== 'AGENTS.md' ? 'selected' : ''}>GEMINI.md</option>
            <option value="AGENTS.md" ${initial.fileName === 'AGENTS.md' ? 'selected' : ''}>AGENTS.md</option>
          </select>
        </div>
      ` : `<div class="field"><label>文件路径</label><div class="mono muted" style="font-size:11px">${esc(initial.path)}</div></div>`}
      <div id="modular-fields" class="${initial.isStandalone ? 'hidden' : ''}">
        <div class="field">
          <label>触发方式 (trigger)</label>
          <select id="f-rule-trigger" class="select">
            <option value="always_on" ${initial.trigger === 'always_on' ? 'selected' : ''}>always_on（每轮无条件注入）</option>
            <option value="model_decision" ${initial.trigger === 'model_decision' ? 'selected' : ''}>model_decision（模型按需读取）</option>
            <option value="glob" ${initial.trigger === 'glob' ? 'selected' : ''}>glob（读写匹配文件时注入）</option>
            <option value="manual" ${initial.trigger === 'manual' ? 'selected' : ''}>manual（仅 @提及时注入）</option>
          </select>
        </div>
        <div class="field">
          <label>描述 (description)</label>
          <input id="f-rule-desc" class="input" type="text" value="${esc(initial.description || '')}" placeholder="model_decision 必填：说明何时适用此规则">
        </div>
        <div class="field">
          <label>匹配路径 (globs)</label>
          <input id="f-rule-globs" class="input mono" type="text" value="${esc(initial.globs || '')}" placeholder="例如 *.ts, *.tsx, *.vue">
        </div>
      </div>
      <div class="field">
        <label>规则正文 (Markdown，支持 @[label](path) 引入外部文件)</label>
        <textarea id="f-rule-body" class="textarea">${esc(initial.body ?? initial.content ?? '')}</textarea>
      </div>
    `;

    openModal(isNew ? '新建规则' : `编辑 ${initial.fileName}`, html, [
      { label: '取消', className: 'btn', onClick: closeModal },
      {
        label: '保存规则',
        className: 'btn btn-primary',
        onClick: async () => {
          const isStandalone = isNew
            ? $('f-rule-kind').value === 'standalone'
            : initial.isStandalone;
          const chosenFileName = isNew
            ? (isStandalone ? $('f-rule-rootname').value : $('f-rule-filename').value.trim())
            : initial.fileName;
          const payload = {
            path: initial.path || '',
            scope: isNew ? $('f-rule-scope').value : initial.scope,
            isStandalone,
            fileName: chosenFileName,
            trigger: $('f-rule-trigger')?.value || 'always_on',
            description: $('f-rule-desc')?.value || '',
            globs: $('f-rule-globs')?.value || '',
            body: $('f-rule-body').value,
          };
          const res = await apiPost('/api/rules/save', payload);
          if (res.ok) {
            closeModal();
            showToast('规则已保存（已自动生成 .bak 备份）');
            refreshAll();
          } else {
            showToast(res.error || '保存失败', 'err');
          }
        },
      },
    ]);

    if (isNew) {
      $('f-rule-kind').addEventListener('change', (e) => {
        const standalone = e.target.value === 'standalone';
        $('modular-fields').classList.toggle('hidden', standalone);
        $('wrap-rule-filename-text').classList.toggle('hidden', standalone);
        $('wrap-rule-filename-root').classList.toggle('hidden', !standalone);
      });
    }
  }

  // ---------- MCP TAB ----------
  /**
   * 渲染单个 MCP 服务卡片上的使用校验状态徽章
   * @param {object} m MCP 服务对象
   * @returns {string} HTML 徽章片段
   */
  function mcpVerifyPillHtml(m) {
    if (state.mcpVerifyPending[m.id]) {
      return '<span class="pill accent">校验中…</span>';
    }
    const v = state.mcpVerify[m.id];
    if (!v) return '';
    if (v.status === 'ok') {
      return `<span class="pill good">可用 · ${v.toolCount} 个工具 (${v.latencyMs}ms)</span>`;
    }
    if (v.status === 'warn') {
      return `<span class="pill warn">可连接 · ${v.toolCount} 个工具 (${v.latencyMs}ms)</span>`;
    }
    if (v.status === 'disabled') {
      return '<span class="pill">已停用（未连接）</span>';
    }
    return `<span class="pill bad">校验失败 (${v.latencyMs}ms)</span>`;
  }

  /**
   * 根据工具 inputSchema 生成参数 JSON 示例骨架，便于直接试调用
   * @param {object} schema JSON Schema 对象
   * @returns {object} 参数示例对象
   */
  function buildToolArgsSkeleton(schema = {}) {
    const props = schema && typeof schema.properties === 'object' ? schema.properties : {};
    const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
    const out = {};
    for (const [key, def] of Object.entries(props)) {
      if (!def || typeof def !== 'object') continue;
      if (def.default !== undefined) {
        out[key] = def.default;
      } else if (Array.isArray(def.enum) && def.enum.length > 0) {
        out[key] = def.enum[0];
      } else if (required.has(key)) {
        if (def.type === 'number' || def.type === 'integer') out[key] = 0;
        else if (def.type === 'boolean') out[key] = false;
        else if (def.type === 'array') out[key] = [];
        else if (def.type === 'object') out[key] = {};
        else out[key] = '';
      }
    }
    return out;
  }

  /**
   * 格式化 MCP tools/call 返回内容文本
   * @param {object} callResult 工具调用结果对象
   * @returns {string} 可展示的结果文本
   */
  function formatToolCallOutput(callResult) {
    if (!callResult) return '';
    if (Array.isArray(callResult.content) && callResult.content.length > 0) {
      return callResult.content
        .map((block) => {
          if (block?.type === 'text') return String(block.text ?? '');
          return JSON.stringify(block, null, 2);
        })
        .join('\n\n');
    }
    if (callResult.raw) {
      return JSON.stringify(callResult.raw, null, 2);
    }
    return callResult.error || '无返回内容';
  }

  /**
   * 调用后端校验单个 MCP 服务并更新缓存状态
   * @param {object} item MCP 服务条目或草稿配置
   * @param {{ isDraft?: boolean }} options 校验选项
   * @returns {Promise<object>} 校验结果
   */
  async function verifySingleMcp(item, options = {}) {
    if (!options.isDraft && item?.id) {
      state.mcpVerifyPending[item.id] = true;
      renderMcp();
    }
    try {
      const payload = options.isDraft
        ? { draft: item }
        : { scope: item.scope, name: item.name };
      const res = await apiPost('/api/mcp/verify', payload);
      if (!res.ok) {
        throw new Error(res.error || '校验请求失败');
      }
      if (!options.isDraft && item?.id) {
        state.mcpVerify[item.id] = res.result;
      }
      return res.result;
    } finally {
      if (!options.isDraft && item?.id) {
        delete state.mcpVerifyPending[item.id];
        renderMcp();
      }
    }
  }

  /**
   * 渲染 MCP 使用校验弹窗内容（静态检查、握手信息、工具列表与在线试调用）
   * @param {object} item MCP 服务配置项
   * @param {object | null} initialResult 已有校验结果，为空时自动发起校验
   */
  function openMcpVerifyModal(item, initialResult = null) {
    /**
     * 渲染校验结果区域与工具列表交互
     * @param {object | null} result 校验结果对象
     * @param {boolean} loading 是否正在校验
     * @param {string} loadError 请求本身异常信息
     */
    const renderBody = (result, loading = false, loadError = '') => {
      if (loading) {
        return `
          <div class="verify-summary">
            <div style="font-weight:600">正在校验 <span class="mono">${esc(item.name)}</span>…</div>
            <div class="muted" style="font-size:11px">正在检查本地命令 / 端点格式并尝试执行 MCP 协议握手（initialize + tools/list）…</div>
          </div>`;
      }
      if (loadError) {
        return `<div class="verify-check-item error">校验请求失败：${esc(loadError)}</div>`;
      }
      if (!result) {
        return '<div class="empty-box">暂无校验结果。</div>';
      }

      const statusLabel = result.status === 'ok'
        ? '校验通过'
        : result.status === 'warn'
          ? '可连接（有提示）'
          : result.status === 'disabled'
            ? '已停用'
            : '校验失败';
      const statusTone = result.status === 'ok'
        ? 'good'
        : result.status === 'warn'
          ? 'warn'
          : result.status === 'disabled'
            ? ''
            : 'bad';
      const serverTitle = result.serverInfo?.name
        ? `${result.serverInfo.name}${result.serverInfo.version ? ` v${result.serverInfo.version}` : ''}`
        : '未提供 serverInfo';

      const checksHtml = (result.staticCheck?.checks || []).map((c) => {
        const icon = c.level === 'error' ? '✕' : c.level === 'warn' ? '!' : '✓';
        const cls = c.level === 'error' ? 'error' : c.level === 'warn' ? 'warn' : '';
        return `<div class="verify-check-item ${cls}"><strong>[${icon}]</strong><span>${esc(c.message)}</span></div>`;
      }).join('');

      const diagHtml = (result.error || result.stderr)
        ? `
          <div class="field">
            <label>错误与诊断日志</label>
            ${result.error ? `<div class="verify-check-item error" style="margin-bottom:6px">${esc(result.error)}</div>` : ''}
            ${result.stderr ? `<pre class="verify-log">${esc(result.stderr)}</pre>` : ''}
          </div>`
        : '';

      const tools = result.tools || [];
      const toolsSectionHtml = result.ok
        ? `
          <div class="section-head" style="margin: 8px 0 6px;">
            <span class="section-title">发现的 MCP 工具 (${tools.length})</span>
            ${tools.length > 4 ? '<input id="input-verify-tool-filter" class="input" style="max-width:190px;padding:3px 7px;font-size:11px" type="text" placeholder="筛选工具名/描述…">' : ''}
          </div>
          ${tools.length === 0
            ? '<div class="empty-box">握手成功，但该服务未返回任何工具（tools/list 为空）。</div>'
            : `
              <div class="cat-notice" style="margin-bottom:8px">提示：点击「试调用」将真实向该 MCP 发送 tools/call 请求，请确认参数安全。</div>
              <div id="verify-tools-container" class="verify-tools-list">
                ${tools.map((t, idx) => {
                  const props = t.inputSchema?.properties || {};
                  const reqSet = new Set(Array.isArray(t.inputSchema?.required) ? t.inputSchema.required : []);
                  const paramPills = Object.entries(props).map(([pk, pv]) => {
                    const mark = reqSet.has(pk) ? '*' : '';
                    const typ = pv?.type || 'any';
                    return `<span class="pill mono">${esc(pk)}${mark}: ${esc(typ)}</span>`;
                  }).join('');
                  const skeletonJson = JSON.stringify(buildToolArgsSkeleton(t.inputSchema), null, 2);
                  return `
                    <div class="verify-tool-card" data-tool-search="${esc(`${t.name} ${t.description || ''}`.toLowerCase())}">
                      <div class="verify-tool-head">
                        <div class="card-title mono" style="font-size:12px">${esc(t.name)}</div>
                        <button class="btn btn-xs btn-toggle-tool-call" data-idx="${idx}" type="button">试调用</button>
                      </div>
                      ${t.description ? `<div class="muted" style="font-size:11px">${esc(t.description)}</div>` : ''}
                      ${paramPills ? `<div class="badges">${paramPills}</div>` : '<div class="muted" style="font-size:11px">无声明参数</div>'}
                      <div id="tool-call-panel-${idx}" class="verify-tool-call-box hidden">
                        <label style="font-size:11px;color:var(--text-muted)">调用参数 (JSON)</label>
                        <textarea id="tool-call-args-${idx}" class="textarea" style="min-height:76px;font-size:11px">${esc(skeletonJson)}</textarea>
                        <div class="toolbar">
                          <button class="btn btn-xs btn-primary btn-run-tool-call" data-idx="${idx}" data-tool="${esc(t.name)}" type="button">执行校验 (tools/call)</button>
                        </div>
                        <div id="tool-call-output-${idx}" class="hidden"></div>
                      </div>
                    </div>`;
                }).join('')}
              </div>`}`
        : '';

      return `
        <div class="verify-summary">
          <div class="card-head">
            <div>
              <div class="card-title mono">${esc(item.name)}</div>
              <div class="muted" style="font-size:11px">服务端：${esc(serverTitle)}</div>
            </div>
            <div class="badges">
              <span class="pill ${statusTone}">${statusLabel}</span>
              <span class="pill accent">${item.transport === 'stdio' ? 'Stdio' : 'HTTP'}</span>
              <span class="pill mono">${result.latencyMs}ms</span>
            </div>
          </div>
          ${result.protocolVersion ? `<div class="muted" style="font-size:11px">协议版本：<code class="mono">${esc(result.protocolVersion)}</code></div>` : ''}
        </div>
        ${checksHtml ? `<div class="verify-checks">${checksHtml}</div>` : ''}
        ${diagHtml}
        ${toolsSectionHtml}
      `;
    };

    const bindInteractions = () => {
      const filterInput = $('input-verify-tool-filter');
      if (filterInput) {
        filterInput.addEventListener('input', () => {
          const kw = filterInput.value.trim().toLowerCase();
          document.querySelectorAll('#verify-tools-container .verify-tool-card').forEach((card) => {
            const hay = card.dataset.toolSearch || '';
            card.classList.toggle('hidden', Boolean(kw) && !hay.includes(kw));
          });
        });
      }

      document.querySelectorAll('.btn-toggle-tool-call').forEach((btn) => {
        btn.addEventListener('click', () => {
          const panel = $(`tool-call-panel-${btn.dataset.idx}`);
          if (panel) panel.classList.toggle('hidden');
        });
      });

      document.querySelectorAll('.btn-run-tool-call').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const idx = btn.dataset.idx;
          const toolName = btn.dataset.tool;
          const argsRaw = $(`tool-call-args-${idx}`)?.value || '{}';
          const outEl = $(`tool-call-output-${idx}`);

          let parsedArgs = {};
          try {
            parsedArgs = argsRaw.trim() ? JSON.parse(argsRaw) : {};
            if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
              throw new Error('参数必须是 JSON 对象');
            }
          } catch (err) {
            showToast(`参数 JSON 解析失败：${err.message}`, 'err');
            return;
          }

          btn.disabled = true;
          btn.textContent = '执行中…';
          outEl.classList.remove('hidden');
          outEl.innerHTML = '<div class="muted" style="font-size:11px">正在建立会话并执行 tools/call…</div>';

          try {
            const res = await apiPost('/api/mcp/call-tool', {
              scope: item.scope,
              name: item.name,
              toolName,
              arguments: parsedArgs,
            });
            const callRes = res.toolCallResult;
            const ok = Boolean(res.ok && callRes?.ok);
            const pill = ok
              ? `<span class="pill good">调用成功 (${callRes?.latencyMs ?? 0}ms)</span>`
              : `<span class="pill bad">调用失败 (${callRes?.latencyMs ?? 0}ms)</span>`;
            const outputText = callRes ? formatToolCallOutput(callRes) : (res.error || '调用失败');
            outEl.innerHTML = `
              <div class="badges" style="margin-bottom:4px">${pill}</div>
              <pre class="verify-log" style="margin-bottom:0">${esc(outputText)}</pre>
            `;
          } catch (err) {
            outEl.innerHTML = `<div class="verify-check-item error">${esc(err.message || '试调用异常')}</div>`;
          } finally {
            btn.disabled = false;
            btn.textContent = '执行校验 (tools/call)';
          }
        });
      });
    };

    const runAndRender = async () => {
      $('modal-body').innerHTML = renderBody(null, true);
      try {
        const result = await verifySingleMcp(item);
        $('modal-body').innerHTML = renderBody(result, false);
        bindInteractions();
      } catch (err) {
        $('modal-body').innerHTML = renderBody(null, false, err.message || '校验失败');
      }
    };

    openModal(`MCP 使用校验: ${item.name}`, renderBody(initialResult, !initialResult), [
      { label: '关闭', className: 'btn', onClick: closeModal },
      { label: '重新校验', className: 'btn btn-primary', onClick: runAndRender },
    ]);

    if (initialResult) {
      bindInteractions();
    } else {
      runAndRender();
    }
  }

  function renderMcp() {
    const { items } = state.overview.mcp;
    const btnVerifyAll = $('btn-mcp-verify-all');
    if (btnVerifyAll) {
      btnVerifyAll.disabled = state.mcpVerifyAllPending || items.length === 0;
      btnVerifyAll.textContent = state.mcpVerifyAllPending ? '校验中…' : '一键校验';
    }

    const container = $('mcp-list');
    if (!items.length) {
      container.innerHTML = '<div class="empty-box">暂无 MCP 服务配置，点击「+ 添加 MCP」或选择示例模板。</div>';
      return;
    }

    container.innerHTML = items.map((m) => {
      const endpoint = m.transport === 'stdio'
        ? `${m.command} ${(m.args || []).join(' ')}`
        : m.url;
      const warnHtml = (m.warnings || []).includes('legacy_sse_unsupported')
        ? '<span class="pill bad">检测到 /sse：Antigravity 仅支持 Streamable HTTP (/mcp)</span>'
        : (m.warnings || []).includes('missing_endpoint')
          ? '<span class="pill warn">缺少端点配置</span>'
          : '';
      const verifyResult = state.mcpVerify[m.id];
      const verifyErrLine = verifyResult?.status === 'fail' && verifyResult?.error
        ? `<div class="muted" style="font-size:11px;color:var(--bad)">校验异常：${esc(verifyResult.error)}</div>`
        : '';
      const verifyBadgeHtml = mcpVerifyPillHtml(m);
      return `
        <article class="card">
          <div class="card-head">
            <div class="card-title-wrap">
              <div class="card-title">${esc(m.name)}</div>
              <div class="card-sub mono">${esc(endpoint)}</div>
            </div>
            <div class="badges">
              <span class="pill">${m.scope === 'workspace' ? '工作区' : '全局主源'}</span>
              <span class="pill accent">${m.transport === 'stdio' ? 'Stdio' : 'HTTP'}</span>
              ${m.disabled ? '<span class="pill warn">已停用</span>' : ''}
            </div>
          </div>
          ${(warnHtml || verifyBadgeHtml) ? `<div class="badges">${warnHtml}${verifyBadgeHtml}</div>` : ''}
          ${verifyErrLine}
          <div class="card-actions">
            <button class="btn btn-xs btn-primary btn-verify-mcp" data-id="${esc(m.id)}" type="button" ${state.mcpVerifyPending[m.id] ? 'disabled' : ''}>使用校验</button>
            <button class="btn btn-xs btn-edit-mcp" data-id="${esc(m.id)}" type="button">编辑</button>
            <button class="btn btn-xs btn-danger btn-del-mcp" data-scope="${esc(m.scope)}" data-name="${esc(m.name)}" data-id="${esc(m.id)}" type="button">删除</button>
          </div>
        </article>`;
    }).join('');

    container.querySelectorAll('.btn-verify-mcp').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = items.find((x) => x.id === btn.dataset.id);
        if (item) openMcpVerifyModal(item, state.mcpVerify[item.id] || null);
      });
    });
    container.querySelectorAll('.btn-edit-mcp').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = items.find((x) => x.id === btn.dataset.id);
        if (item) openMcpEditor(item);
      });
    });
    container.querySelectorAll('.btn-del-mcp').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await apiPost('/api/mcp/delete', { scope: btn.dataset.scope, name: btn.dataset.name });
        if (res.ok) {
          delete state.mcpVerify[btn.dataset.id];
          showToast(`已移除 MCP: ${btn.dataset.name}`);
          refreshAll();
        } else {
          showToast(res.error || '删除失败', 'err');
        }
      });
    });
  }

  function kvToLines(obj = {}) {
    return Object.entries(obj || {}).map(([k, v]) => `${k}=${v}`).join('\n');
  }

  function linesToKv(text = '') {
    const out = {};
    for (const raw of String(text || '').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf('=');
      if (idx === -1) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      if (k) out[k] = v;
    }
    return out;
  }

  function openMcpEditor(item = null, tpl = null) {
    const isNew = !item;
    const hasWs = Boolean(state.overview?.settings?.activeWorkspace);
    const data = tpl
      ? {
          scope: 'master',
          name: tpl.name,
          transport: tpl.config.command ? 'stdio' : 'http',
          command: tpl.config.command || '',
          args: tpl.config.args || [],
          env: tpl.config.env || {},
          url: tpl.config.url || '',
          headers: tpl.config.headers || {},
        }
      : item || {
          scope: 'master',
          name: '',
          transport: 'stdio',
          command: 'npx',
          args: [],
          env: {},
          url: '',
          headers: {},
        };

    const html = `
      ${isNew && hasWs ? `
        <div class="field">
          <label>作用域</label>
          <select id="f-mcp-scope" class="select">
            <option value="master" selected>全局主源</option>
            <option value="workspace">项目工作区 (.agents/mcp_config.json)</option>
          </select>
        </div>` : ''}
      <div class="field">
        <label>服务名称</label>
        <input id="f-mcp-name" class="input mono" type="text" value="${esc(data.name)}" placeholder="例如 sqlite-helper">
      </div>
      <div class="field">
        <label>传输模式</label>
        <select id="f-mcp-transport" class="select">
          <option value="stdio" ${data.transport === 'stdio' ? 'selected' : ''}>本地命令行 (Stdio)</option>
          <option value="http" ${data.transport === 'http' ? 'selected' : ''}>远程服务 (Streamable HTTP)</option>
        </select>
      </div>
      <div id="mcp-stdio-fields" class="${data.transport === 'http' ? 'hidden' : ''}">
        <div class="field">
          <label>命令 (command)</label>
          <input id="f-mcp-cmd" class="input mono" type="text" value="${esc(data.command || '')}" placeholder="npx / node / python / uvx">
        </div>
        <div class="field">
          <label>参数 (args，每行一个)</label>
          <textarea id="f-mcp-args" class="textarea" style="min-height:80px">${esc((data.args || []).join('\n'))}</textarea>
        </div>
        <div class="field">
          <label>环境变量 (env，每行 KEY=VALUE)</label>
          <textarea id="f-mcp-env" class="textarea" style="min-height:70px">${esc(kvToLines(data.env))}</textarea>
        </div>
      </div>
      <div id="mcp-http-fields" class="${data.transport === 'stdio' ? 'hidden' : ''}">
        <div class="field">
          <label>端点 URL (Streamable HTTP，通常以 /mcp 结尾)</label>
          <input id="f-mcp-url" class="input mono" type="text" value="${esc(data.url || '')}" placeholder="https://mcp.example.com/mcp">
        </div>
        <div class="field">
          <label>请求头 (headers，每行 KEY=VALUE)</label>
          <textarea id="f-mcp-headers" class="textarea" style="min-height:70px">${esc(kvToLines(data.headers))}</textarea>
        </div>
      </div>
      <div class="field">
        <label class="toggle-switch">
          <input id="f-mcp-disabled" type="checkbox" ${data.disabled ? 'checked' : ''}>
          <span>暂不启用该服务 (disabled)</span>
        </label>
      </div>
      <div id="mcp-editor-verify-box" class="inline-verify-box hidden"></div>
    `;

    /**
     * 收集当前 MCP 编辑表单内容用于保存或保存前校验
     * @returns {object} MCP 配置请求载荷
     */
    const collectMcpPayload = () => ({
      scope: isNew ? ($('f-mcp-scope')?.value || 'master') : data.scope,
      previousName: isNew ? '' : data.name,
      name: $('f-mcp-name').value.trim(),
      transport: $('f-mcp-transport').value,
      command: $('f-mcp-cmd').value.trim(),
      args: $('f-mcp-args').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
      env: linesToKv($('f-mcp-env').value),
      url: $('f-mcp-url').value.trim(),
      headers: linesToKv($('f-mcp-headers').value),
      disabled: Boolean($('f-mcp-disabled')?.checked),
    });

    openModal(isNew ? '添加 MCP Server' : `编辑 MCP: ${data.name}`, html, [
      { label: '取消', className: 'btn', onClick: closeModal },
      {
        label: '校验配置',
        className: 'btn',
        onClick: async () => {
          const box = $('mcp-editor-verify-box');
          box.classList.remove('hidden');
          box.innerHTML = '<div class="muted">正在执行配置检查与协议握手…</div>';
          try {
            const draft = collectMcpPayload();
            const result = await verifySingleMcp(draft, { isDraft: true });
            const tone = result.status === 'ok' ? 'good' : result.status === 'warn' ? 'warn' : 'bad';
            const label = result.ok
              ? `可用 · 发现 ${result.toolCount} 个工具 (${result.latencyMs}ms)`
              : `校验失败 (${result.latencyMs}ms)`;
            const toolNames = (result.tools || []).slice(0, 8).map((t) => t.name).join(', ');
            const extraTools = result.toolCount > 8 ? ` 等共 ${result.toolCount} 个` : '';
            box.innerHTML = `
              <div class="badges"><span class="pill ${tone}">${label}</span></div>
              ${result.error ? `<div style="color:var(--bad)">${esc(result.error)}</div>` : ''}
              ${toolNames ? `<div class="muted mono">工具：${esc(toolNames)}${esc(extraTools)}</div>` : ''}
              ${result.stderr ? `<pre class="verify-log" style="margin-bottom:0">${esc(result.stderr)}</pre>` : ''}
            `;
          } catch (err) {
            box.innerHTML = `<div style="color:var(--bad)">${esc(err.message || '校验失败')}</div>`;
          }
        },
      },
      {
        label: '保存配置',
        className: 'btn btn-primary',
        onClick: async () => {
          const payload = collectMcpPayload();
          const res = await apiPost('/api/mcp/save', payload);
          if (res.ok) {
            if (!isNew && item?.id) {
              delete state.mcpVerify[item.id];
            }
            delete state.mcpVerify[`${payload.scope}:${payload.name}`];
            closeModal();
            showToast('MCP 配置已保存（可点击「使用校验」或「重载 MCP」）');
            refreshAll();
          } else {
            showToast(res.error || '保存失败', 'err');
          }
        },
      },
    ]);

    $('f-mcp-transport').addEventListener('change', (e) => {
      const isHttp = e.target.value === 'http';
      $('mcp-stdio-fields').classList.toggle('hidden', isHttp);
      $('mcp-http-fields').classList.toggle('hidden', !isHttp);
    });
  }

  function openRawJsonEditor(title, initialRaw, saveEndpoint, scope = 'master') {
    const html = `
      <div class="field">
        <label>原始 JSON 内容</label>
        <textarea id="f-raw-json" class="textarea" style="min-height:280px">${esc(initialRaw || '{}')}</textarea>
      </div>
    `;
    openModal(title, html, [
      { label: '取消', className: 'btn', onClick: closeModal },
      {
        label: '保存 JSON',
        className: 'btn btn-primary',
        onClick: async () => {
          const res = await apiPost(saveEndpoint, { scope, rawJson: $('f-raw-json').value });
          if (res.ok) {
            if (saveEndpoint === '/api/mcp/save') {
              state.mcpVerify = {};
            }
            closeModal();
            showToast('JSON 已保存');
            refreshAll();
          } else {
            showToast(res.error || 'JSON 格式或写入错误', 'err');
          }
        },
      },
    ]);
  }

  // ---------- CLIENTS & LINKS TAB ----------
  function statusPillHtml(t) {
    const map = {
      master_self: 'accent',
      synced: 'good',
      linked: 'good',
      drifted: 'warn',
      missing: 'pill',
      broken_link: 'bad',
      error: 'bad',
    };
    return `<span class="pill ${map[t.status] || ''}">${esc(t.statusLabel || t.status)}</span>`;
  }

  /**
   * 渲染「跨端同步」二级子 Tab、分类开关、工具栏及当前分类下的目标卡片
   */
  function renderClients() {
    const targets = state.overview.targets || [];
    const syncCategories = getSyncCategories();
    const activeCat = SYNC_CAT_META[state.activeSyncCat] ? state.activeSyncCat : 'rules';
    const meta = SYNC_CAT_META[activeCat];
    const catEnabled = syncCategories[activeCat] !== false;

    // 同步二级子 Tab 选中样式与各分类徽章
    document.querySelectorAll('.subtab').forEach((btn) => {
      const cat = btn.dataset.syncCat;
      btn.classList.toggle('active', cat === activeCat);
      const badgeEl = $(`badge-sync-${cat}`);
      if (!badgeEl) return;
      const list = targets.filter((t) => getTargetCategory(t) === cat);
      if (syncCategories[cat] === false) {
        badgeEl.textContent = '已关闭';
      } else {
        const drifted = list.filter(
          (t) => t.enabled && !t.isMasterSelf && (t.status === 'drifted' || t.status === 'missing' || t.status === 'broken_link'),
        ).length;
        badgeEl.textContent = drifted > 0 ? `${drifted} 待同步` : String(list.filter((t) => t.enabled).length);
      }
    });

    const catTargets = targets.filter((t) => getTargetCategory(t) === activeCat);
    const enabledTargets = catTargets.filter((t) => t.enabled);
    const syncableTargets = enabledTargets.filter((t) => !t.isMasterSelf);
    const syncedCount = enabledTargets.filter(
      (t) => t.status === 'synced' || t.status === 'linked' || t.status === 'master_self',
    ).length;

    $('clients-summary').textContent = catEnabled
      ? `${meta.label}已启用 ${enabledTargets.length} 个目标 · ${syncedCount}/${enabledTargets.length} 处于最新状态`
      : `${meta.label}同步已关闭 · 共 ${catTargets.length} 个目标`;

    const chkCat = $('chk-sync-cat-enable');
    chkCat.checked = catEnabled;
    $('label-sync-cat-enable').textContent = catEnabled ? `本分类同步：已开启` : `本分类同步：已关闭`;
    $('sync-cat-notice').classList.toggle('hidden', catEnabled);

    const btnPreviewSync = $('btn-preview-sync-cat');
    btnPreviewSync.textContent = `预览并同步已启用${meta.label}`;
    btnPreviewSync.disabled = !catEnabled || syncableTargets.length === 0;
    btnPreviewSync.title = !catEnabled
      ? `请先开启「${meta.label}」分类同步开关`
      : syncableTargets.length === 0
        ? `当前分类没有需要同步的已启用目标`
        : `预览并确认同步当前分类已启用的目标`;

    const container = $('clients-list');
    if (!catTargets.length) {
      container.innerHTML = `<div class="empty-box">当前「${esc(meta.label)}」分类下暂无同步目标，可点击「+ 自定义目标」添加。</div>`;
      return;
    }

    container.innerHTML = catTargets.map((t) => {
      const modeNames = {
        'sync-replace': '覆盖同步',
        'sync-merge-json': 'JSON局部合并',
        'sync-merge-toml': 'TOML局部合并',
        hardlink: 'Hard Link',
        junction: 'Junction联接',
        'native-plugin-mount': 'plugins.json挂载',
      };
      return `
        <article class="card">
          <div class="card-head">
            <div class="card-title-wrap">
              <div class="card-title">${esc(t.name)}</div>
              <div class="card-sub mono">${esc(t.resolvedTarget)}</div>
            </div>
            <div class="badges">
              ${statusPillHtml(t)}
            </div>
          </div>
          <div class="badges">
            <label class="toggle-switch">
              <input type="checkbox" class="chk-target-enable" data-id="${esc(t.id)}" ${t.enabled ? 'checked' : ''}>
              <span>启用</span>
            </label>
            <span class="pill">${esc(t.client)}</span>
            <span class="pill">${esc(t.kind)}</span>
            <span class="pill accent">${esc(modeNames[t.mode] || t.mode)}</span>
            ${t.clientDirExists ? '<span class="pill good">目录存在</span>' : '<span class="pill">目录未创建</span>'}
            ${t.hasBackup ? '<span class="pill">有 .bak</span>' : ''}
          </div>
          ${t.warnings?.length ? `<div class="muted" style="font-size:11px;color:var(--warn)">${esc(t.warnings.join('; '))}</div>` : ''}
          <div class="card-actions">
            ${!t.isMasterSelf ? `
              <button class="btn btn-xs btn-preview-target" data-id="${esc(t.id)}" type="button">预览差异</button>
              <button class="btn btn-xs btn-primary btn-sync-target" data-id="${esc(t.id)}" type="button" ${!catEnabled ? 'disabled title="当前分类同步已关闭"' : ''}>${t.mode === 'junction' || t.mode === 'hardlink' ? '建立链接' : '立即同步'}</button>
            ` : ''}
            <button class="btn btn-xs btn-edit-target" data-id="${esc(t.id)}" type="button">配置</button>
            ${t.hasBackup ? `<button class="btn btn-xs btn-rollback-target" data-id="${esc(t.id)}" type="button">回滚</button>` : ''}
            ${!t.builtin ? `<button class="btn btn-xs btn-danger btn-del-target" data-id="${esc(t.id)}" type="button">移除</button>` : ''}
          </div>
        </article>`;
    }).join('');

    container.querySelectorAll('.chk-target-enable').forEach((chk) => {
      chk.addEventListener('change', async () => {
        const target = targets.find((x) => x.id === chk.dataset.id);
        if (!target) return;
        const res = await apiPost('/api/targets/save', { ...target, enabled: chk.checked });
        if (res.ok) refreshAll();
      });
    });

    container.querySelectorAll('.btn-preview-target').forEach((btn) => {
      btn.addEventListener('click', () => previewAndConfirmSync([btn.dataset.id], { allowApply: catEnabled }));
    });

    container.querySelectorAll('.btn-sync-target').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!catEnabled) return;
        const res = await apiPost('/api/targets/sync', { ids: [btn.dataset.id] });
        if (res.ok) {
          showToast('同步/链接完成');
        } else {
          const errMsg = res.results?.find((r) => !r.ok)?.error || res.error || '操作失败';
          showToast(errMsg, 'err');
        }
        refreshAll();
      });
    });

    container.querySelectorAll('.btn-edit-target').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = targets.find((x) => x.id === btn.dataset.id);
        if (target) openTargetEditor(target);
      });
    });

    container.querySelectorAll('.btn-rollback-target').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await apiPost('/api/targets/rollback', { id: btn.dataset.id });
        if (res.ok) {
          showToast('已从 .bak 备份回滚');
          refreshAll();
        } else {
          showToast(res.error || '回滚失败', 'err');
        }
      });
    });

    container.querySelectorAll('.btn-del-target').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await apiPost('/api/targets/delete', { id: btn.dataset.id });
        if (res.ok) {
          showToast('已移除自定义目标');
          refreshAll();
        }
      });
    });
  }

  /**
   * 弹出指定目标的 Dry-Run Diff 预览框，按分类开关决定是否允许确认写入
   * @param {string[]|null} ids 需要预览的目标 ID 列表
   * @param {{ allowApply?: boolean, title?: string }} options 预览弹窗选项
   */
  async function previewAndConfirmSync(ids = null, { allowApply = true, title = '变更预览（Dry-Run Diff）' } = {}) {
    const res = await apiPost('/api/targets/preview', ids ? { ids } : {});
    if (!res.ok) {
      showToast(res.error || '预览失败', 'err');
      return;
    }

    const previews = res.previews || [];
    const html = previews.map((p) => {
      const ins = p.inspected;
      if (ins.isMasterSelf) {
        return `<div class="card"><div class="card-title">${esc(ins.name)}</div><div class="muted">当前为主源本身，跳过。</div></div>`;
      }
      if (!p.ok) {
        return `<div class="card"><div class="card-title">${esc(ins.name)}</div><div style="color:var(--bad)">${esc(p.error)}</div></div>`;
      }
      let diffHtml = '';
      if (ins.mode === 'junction') {
        diffHtml = `<div class="muted">将建立 Directory Junction：<br><code class="mono">${esc(ins.resolvedTarget)}</code> → <code class="mono">${esc(ins.sourcePath)}</code></div>`;
      } else if (!ins.diff?.changed) {
        diffHtml = '<div class="muted">与主源一致，无需更改。</div>';
      } else {
        const linesHtml = (ins.diff.lines || []).map((l) => {
          const cls = l.type === 'add' ? 'diff-line-add' : l.type === 'del' ? 'diff-line-del' : 'diff-line-ctx';
          const prefix = l.type === 'add' ? '+ ' : l.type === 'del' ? '- ' : '  ';
          return `<div class="${cls}">${esc(prefix + l.text)}</div>`;
        }).join('');
        diffHtml = `<div class="diff-box">${linesHtml}${ins.diff.truncated ? '\n... (已截断)' : ''}</div>`;
      }
      return `
        <div style="margin-bottom:10px">
          <div style="font-weight:600;margin-bottom:4px">${esc(ins.name)} <span class="pill">${esc(ins.statusLabel)}</span></div>
          ${diffHtml}
        </div>`;
    }).join('');

    const footButtons = [{ label: allowApply ? '取消' : '关闭', className: 'btn', onClick: closeModal }];
    if (allowApply) {
      footButtons.push({
        label: '确认执行同步/链接',
        className: 'btn btn-primary',
        onClick: async () => {
          const applyRes = await apiPost('/api/targets/sync', ids ? { ids } : {});
          closeModal();
          if (applyRes.ok) {
            showToast('所选目标已同步完成（已自动保留 .bak 备份）');
          } else {
            const firstErr = applyRes.results?.find((r) => !r.ok)?.error || applyRes.error || '部分同步失败';
            showToast(firstErr, 'err');
          }
          refreshAll();
        },
      });
    }

    const noticeHtml = allowApply
      ? ''
      : '<div class="cat-notice" style="margin-bottom:10px">当前分类同步已关闭，本次仅为只读差异预览。</div>';

    openModal(title, noticeHtml + (html || '<div class="empty-box">没有可预览的目标</div>'), footButtons);
  }

  /**
   * 打开同步目标的新建/编辑弹窗
   * @param {object|null} target 已有目标对象，为空时表示新建
   * @param {string} defaultKind 新建时预选的配置类型
   */
  function openTargetEditor(target = null, defaultKind = 'rules') {
    const isNew = !target;
    const data = target || {
      id: '',
      name: '',
      client: 'custom',
      kind: defaultKind || 'rules',
      targetPath: '',
      sourcePath: '',
      mode: defaultKind === 'skills_dir' ? 'junction' : 'sync-replace',
      mergeKey: 'mcpServers',
      enabled: true,
      builtin: false,
    };

    const html = `
      <div class="field">
        <label>显示名称</label>
        <input id="f-tgt-name" class="input" type="text" value="${esc(data.name)}" placeholder="例如 某项目规范 / Qoder MCP">
      </div>
      <div class="field">
        <label>客户端标识</label>
        <input id="f-tgt-client" class="input mono" type="text" value="${esc(data.client)}" placeholder="cursor / claude-code / codex / qoder / custom">
      </div>
      <div class="field">
        <label>配置类型 (kind)</label>
        <select id="f-tgt-kind" class="select">
          <option value="rules" ${data.kind === 'rules' ? 'selected' : ''}>全局规则 (Markdown)</option>
          <option value="mcp" ${data.kind === 'mcp' ? 'selected' : ''}>MCP 服务配置</option>
          <option value="skills_dir" ${data.kind === 'skills_dir' ? 'selected' : ''}>Skills 目录</option>
          <option value="rules_dir" ${data.kind === 'rules_dir' ? 'selected' : ''}>Rules 目录</option>
        </select>
      </div>
      <div class="field">
        <label>目标文件路径（支持 ~/）</label>
        <input id="f-tgt-path" class="input mono" type="text" value="${esc(data.targetPath)}" placeholder="例如 D:\\projects\\app\\.agents\\AGENTS.md 或 ~/.qoder/mcp.json">
      </div>
      <div class="field">
        <label>链接/同步模式</label>
        <select id="f-tgt-mode" class="select">
          <option value="sync-replace" ${data.mode === 'sync-replace' ? 'selected' : ''}>覆盖同步 (sync-replace，自动 .bak)</option>
          <option value="sync-merge-json" ${data.mode === 'sync-merge-json' ? 'selected' : ''}>JSON 局部键合并 (仅合并 mcpServers)</option>
          <option value="sync-merge-toml" ${data.mode === 'sync-merge-toml' ? 'selected' : ''}>Codex TOML 局部节合并 ([mcp_servers])</option>
          <option value="hardlink" ${data.mode === 'hardlink' ? 'selected' : ''}>Windows Hard Link (同盘符实时共享)</option>
          <option value="junction" ${data.mode === 'junction' ? 'selected' : ''}>Windows Junction (目录联接)</option>
          <option value="native-plugin-mount" ${data.mode === 'native-plugin-mount' ? 'selected' : ''}>Antigravity plugins.json 原生挂载</option>
        </select>
      </div>
      <div class="field">
        <label>自定义源路径（留空则使用当前主配置源对应文件/目录）</label>
        <input id="f-tgt-source" class="input mono" type="text" value="${esc(data.sourcePath || '')}" placeholder="可选">
      </div>
    `;

    openModal(isNew ? '添加自定义目标地址' : `配置目标: ${data.name}`, html, [
      { label: '取消', className: 'btn', onClick: closeModal },
      {
        label: '保存目标',
        className: 'btn btn-primary',
        onClick: async () => {
          const res = await apiPost('/api/targets/save', {
            ...data,
            name: $('f-tgt-name').value.trim(),
            client: $('f-tgt-client').value.trim() || 'custom',
            kind: $('f-tgt-kind').value,
            targetPath: $('f-tgt-path').value.trim(),
            mode: $('f-tgt-mode').value,
            sourcePath: $('f-tgt-source').value.trim(),
          });
          if (res.ok) {
            closeModal();
            showToast('目标配置已保存');
            refreshAll();
          } else {
            showToast(res.error || '保存失败', 'err');
          }
        },
      },
    ]);
  }

  // ---------- HOOKS & INVENTORY TAB ----------
  function renderHooks() {
    const items = state.overview.hooks?.items || [];
    const container = $('hooks-list');
    if (!items.length) {
      container.innerHTML = '<div class="empty-box">当前无 hooks.json 配置，可点击「+ 安全示例」快速体验生命周期拦截。</div>';
      return;
    }

    container.innerHTML = items.map((h) => `
      <article class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <div class="card-title">${esc(h.name)}</div>
            <div class="card-sub mono">${esc(h.sourcePath)}</div>
          </div>
          <label class="toggle-switch">
            <input type="checkbox" class="chk-hook-enable" data-scope="${esc(h.scope)}" data-name="${esc(h.name)}" ${h.enabled ? 'checked' : ''}>
            <span>${h.enabled ? '启用' : '停用'}</span>
          </label>
        </div>
        <div class="badges">
          ${(h.events || []).map((ev) => `<span class="pill accent">${esc(ev.event)} · ${esc(ev.matcher)}</span>`).join('')}
        </div>
        <div class="card-actions">
          <button class="btn btn-xs btn-danger btn-del-hook" data-scope="${esc(h.scope)}" data-name="${esc(h.name)}" type="button">删除</button>
        </div>
      </article>`).join('');

    container.querySelectorAll('.chk-hook-enable').forEach((chk) => {
      chk.addEventListener('change', async () => {
        const res = await apiPost('/api/hooks/save', {
          scope: chk.dataset.scope,
          name: chk.dataset.name,
          action: 'toggle',
          enabled: chk.checked,
        });
        if (res.ok) {
          showToast(`Hook ${chk.dataset.name} 已${chk.checked ? '启用' : '停用'}`);
          refreshAll();
        }
      });
    });

    container.querySelectorAll('.btn-del-hook').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const res = await apiPost('/api/hooks/save', {
          scope: btn.dataset.scope,
          name: btn.dataset.name,
          action: 'delete',
        });
        if (res.ok) {
          showToast(`已移除 Hook ${btn.dataset.name}`);
          refreshAll();
        }
      });
    });
  }

  function renderSkillsAndInventory() {
    const container = $('inventory-list');
    const localSkills = state.overview?.skills || [];
    const plugins = state.inventory?.plugins || [];

    const parts = [];
    if (localSkills.length) {
      parts.push(`
        <article class="card">
          <div class="card-title">独立 Skills (${localSkills.length})</div>
          <div class="badges">${localSkills.map((s) => `<span class="pill">${esc(s.name)}</span>`).join('')}</div>
        </article>`);
    }

    if (state.inventory && !state.inventory.available) {
      parts.push(`<div class="muted" style="font-size:11px">Language Server 暂不可达（${esc(state.inventory.error || 'offline')}），仅显示本地文件扫描结果。</div>`);
    } else if (plugins.length) {
      parts.push(...plugins.map((p) => `
        <article class="card">
          <div class="card-head">
            <div class="card-title-wrap">
              <div class="card-title">${esc(p.displayName)} <span class="muted mono" style="font-weight:400">(${esc(p.dir)})</span></div>
              <div class="card-sub mono">${esc(p.path)}</div>
            </div>
            <span class="pill ${p.disabled ? 'warn' : 'good'}">${p.disabled ? '已停用' : '已启用'}</span>
          </div>
          <div class="badges">
            ${p.isBuiltin ? '<span class="pill">内置</span>' : '<span class="pill">用户插件</span>'}
            <span class="pill">Skills ${p.skills.length}</span>
            <span class="pill">Rules ${p.rules.length}</span>
            <span class="pill">MCP ${p.mcpServers.length}</span>
            ${p.hasHooks ? '<span class="pill accent">Hooks</span>' : ''}
          </div>
        </article>`));
    }

    container.innerHTML = parts.join('') || '<div class="empty-box">点击「重新扫描」获取 Antigravity 已安装插件清单。</div>';
  }

  // ---------- Wire top-level buttons & tabs ----------
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.activeTab = tab.dataset.tab;
      document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
      document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('hidden', p.id !== `panel-${state.activeTab}`));
      if (state.activeTab === 'more' && !state.inventory) {
        loadInventory();
      }
    });
  });

  $('btn-paths').addEventListener('click', () => {
    $('paths-drawer').classList.toggle('hidden');
  });
  $('btn-refresh').addEventListener('click', () => {
    refreshAll();
    if (state.activeTab === 'more') loadInventory();
  });
  $('btn-reset-master').addEventListener('click', async () => {
    const res = await apiPost('/api/settings', { masterDir: '' });
    if (res.ok) {
      showToast('已恢复默认全局配置目录');
      refreshAll();
    }
  });
  $('btn-save-paths').addEventListener('click', async () => {
    const res = await apiPost('/api/settings', {
      masterDir: $('input-master-dir').value.trim(),
      activeWorkspace: $('input-workspace-dir').value.trim(),
    });
    if (res.ok) {
      $('paths-drawer').classList.add('hidden');
      showToast('路径配置已更新');
      refreshAll();
    } else {
      showToast(res.error || '更新失败', 'err');
    }
  });

  $('btn-new-rule').addEventListener('click', () => openRuleEditor());
  $('select-rule-template').addEventListener('change', (e) => {
    const tpl = state.overview?.templates?.rules?.find((t) => t.id === e.target.value);
    e.target.value = '';
    if (tpl) openRuleEditor(null, tpl);
  });

  $('btn-new-mcp').addEventListener('click', () => openMcpEditor());
  $('btn-mcp-verify-all').addEventListener('click', async () => {
    if (state.mcpVerifyAllPending) return;
    state.mcpVerifyAllPending = true;
    renderMcp();
    try {
      const res = await apiPost('/api/mcp/verify-all', {});
      if (!res.ok) {
        throw new Error(res.error || '批量校验失败');
      }
      let okCount = 0;
      let failCount = 0;
      for (const item of res.results || []) {
        state.mcpVerify[item.id] = item;
        if (item.status === 'fail') failCount++;
        else if (item.status === 'ok' || item.status === 'warn') okCount++;
      }
      showToast(`校验完成：${okCount} 个可用${failCount ? `，${failCount} 个异常` : ''}`, failCount ? 'err' : 'ok');
    } catch (err) {
      showToast(err.message || '批量校验失败', 'err');
    } finally {
      state.mcpVerifyAllPending = false;
      renderMcp();
    }
  });
  $('select-mcp-template').addEventListener('change', (e) => {
    const tpl = state.overview?.templates?.mcp?.find((t) => t.id === e.target.value);
    e.target.value = '';
    if (tpl) openMcpEditor(null, tpl);
  });
  $('btn-mcp-raw').addEventListener('click', () => {
    const raw = state.overview?.mcp?.scopes?.master?.raw || '{\n  "mcpServers": {}\n}';
    openRawJsonEditor('编辑主 mcp_config.json', raw, '/api/mcp/save', 'master');
  });
  $('btn-mcp-reload').addEventListener('click', async () => {
    const res = await apiPost('/api/mcp/refresh', {});
    if (res.ok) showToast('已发送 MCP 热重载请求');
    else showToast(`重载失败（可前往 ... > MCP Servers 手动刷新）: ${res.error}`, 'err');
  });

  document.querySelectorAll('.subtab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cat = btn.dataset.syncCat;
      if (!cat || !SYNC_CAT_META[cat]) return;
      state.activeSyncCat = cat;
      saveSyncCat(cat);
      if (state.overview) renderClients();
    });
  });

  $('chk-sync-cat-enable').addEventListener('change', async (e) => {
    const cat = state.activeSyncCat;
    const enabled = e.target.checked;
    const label = SYNC_CAT_META[cat]?.label || cat;
    const res = await apiPost('/api/settings', {
      syncCategories: { [cat]: enabled },
    });
    if (res.ok) {
      showToast(enabled ? `已开启「${label}」分类同步` : `已关闭「${label}」分类同步（交由外部工具托管）`);
      refreshAll();
    } else {
      e.target.checked = !enabled;
      showToast(res.error || '更新分类开关失败', 'err');
    }
  });

  $('btn-preview-sync-cat').addEventListener('click', () => {
    const cat = state.activeSyncCat;
    const meta = SYNC_CAT_META[cat] || SYNC_CAT_META.rules;
    const syncCategories = getSyncCategories();
    if (!syncCategories[cat]) {
      showToast(`「${meta.label}」分类同步已关闭，请先开启后再同步`, 'err');
      return;
    }
    const ids = (state.overview?.targets || [])
      .filter((t) => getTargetCategory(t) === cat && t.enabled && !t.isMasterSelf)
      .map((t) => t.id);
    if (!ids.length) {
      showToast(`当前「${meta.label}」分类没有已启用的待同步目标`, 'err');
      return;
    }
    previewAndConfirmSync(ids, {
      allowApply: true,
      title: `预览并同步已启用${meta.label}（Dry-Run Diff）`,
    });
  });

  $('btn-new-target').addEventListener('click', () => {
    const defaultKind = SYNC_CAT_META[state.activeSyncCat]?.defaultKind || 'rules';
    openTargetEditor(null, defaultKind);
  });

  $('btn-hook-template').addEventListener('click', async () => {
    const tpl = state.overview?.templates?.hooks?.[0];
    if (!tpl) return;
    const res = await apiPost('/api/hooks/save', {
      scope: 'master',
      name: tpl.hookName,
      config: tpl.config,
    });
    if (res.ok) {
      showToast('已导入安全 Hook 示例（默认停用状态）');
      refreshAll();
    } else {
      showToast(res.error || '导入失败', 'err');
    }
  });
  $('btn-hooks-raw').addEventListener('click', () => {
    const raw = state.overview?.hooks?.scopes?.master?.raw || '{}';
    openRawJsonEditor('编辑主 hooks.json', raw, '/api/hooks/save', 'master');
  });
  $('btn-reload-inventory').addEventListener('click', loadInventory);

  refreshAll();
})();
