import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCodexHome } from './codex-account.mjs';

/** 单条规则全文内联的 UTF-8 字节上限（4 KB） */
export const RULE_INLINE_MAX_BYTES = 4096;

/** 单次任务全部内联规则的 UTF-8 总字节上限（12 KB） */
export const RULE_TOTAL_INLINE_MAX_BYTES = 12288;

/**
 * 解析规则 Markdown 顶部的 YAML frontmatter，并分离出纯正文内容
 * @param {string} rawText 规则文件原始文本
 * @returns {{ hasFrontmatter: boolean, trigger: string, description: string, codexDisabled: boolean, body: string }} 解析结果
 */
export function parseRuleFrontmatter(rawText) {
  const text = String(rawText || '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return {
      hasFrontmatter: false,
      trigger: 'always_on',
      description: '',
      codexDisabled: false,
      body: text.trim(),
    };
  }

  const block = match[1];
  const body = String(match[2] || '').trim();
  const lines = block.split(/\r?\n/);
  const fm = {};

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    let val = kv[2].trim();

    // 兼容 YAML 多行折叠块（>- / |- / > / |）
    if (val === '>-' || val === '|-' || val === '>' || val === '|') {
      const folded = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        i += 1;
        folded.push(lines[i].trim());
      }
      val = folded.filter(Boolean).join(' ').trim();
    } else if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1).trim();
    }
    fm[key] = val;
  }

  // 未声明 trigger 字段的独立规则默认视为 always_on
  const trigger = String(fm.trigger || 'always_on').trim().toLowerCase() || 'always_on';
  const description = String(fm.description || '').trim().slice(0, 220);
  const codexDisabled = String(fm.codex || '').trim().toLowerCase() === 'false';

  return {
    hasFrontmatter: true,
    trigger,
    description,
    codexDisabled,
    body,
  };
}

/**
 * 检查本机 Codex 全局规则文件（~/.codex/AGENTS.md）是否存在且包含非空内容
 * @param {string} [customCodexHome] 可选自定义 CODEX_HOME 目录（便于单元测试隔离）
 * @returns {boolean} 是否已存在非空 AGENTS.md
 */
export function hasCodexGlobalAgentsMd(customCodexHome) {
  const codexHome = resolveCodexHome(customCodexHome);
  const agentsPath = path.join(codexHome, 'AGENTS.md');
  try {
    if (!fs.existsSync(agentsPath) || !fs.statSync(agentsPath).isFile()) {
      return false;
    }
    const content = fs.readFileSync(agentsPath, 'utf8');
    return content.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * 从当前工作目录向上遍历至 Git 根目录，收集沿途的 Antigravity 项目规则目录
 * @param {string} cwd 当前工作区目录
 * @returns {string[]} 按优先级从高到低（离 cwd 越近越优先）排列的规则目录数组
 */
export function getProjectRuleDirs(cwd) {
  if (!cwd || typeof cwd !== 'string' || !cwd.trim()) return [];
  const startDir = path.resolve(cwd.trim());
  if (!fs.existsSync(startDir)) return [];

  const ancestorDirs = [];
  let cursor = startDir;
  let foundGitRoot = false;

  // 向上最多回溯 12 层查找 Git 仓库根目录
  for (let depth = 0; depth < 12; depth += 1) {
    ancestorDirs.push(cursor);
    const gitMarker = path.join(cursor, '.git');
    if (fs.existsSync(gitMarker)) {
      foundGitRoot = true;
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  // 非 Git 仓库时仅扫描当前 cwd，避免越界扫到磁盘根目录的无关目录
  const effectiveAncestors = foundGitRoot ? ancestorDirs : [startDir];
  const ruleDirs = [];
  for (const dir of effectiveAncestors) {
    ruleDirs.push(path.join(dir, '.agents', 'rules'));
    ruleDirs.push(path.join(dir, '.agent', 'rules'));
  }
  return ruleDirs;
}

/**
 * 查找本机 Antigravity 全局主规则 GEMINI.md 路径（仅在 ~/.codex/AGENTS.md 缺失时作为兜底）
 * @param {string[]} [customCandidates] 测试用自定义候选路径列表
 * @returns {string} 命中的非空文件绝对路径，未找到返回空字符串
 */
export function resolveGlobalGeminiFallbackPath(customCandidates = null) {
  const home = os.homedir();
  const candidates = Array.isArray(customCandidates)
    ? customCandidates
    : [path.join(home, '.gemini', 'config', 'GEMINI.md'), path.join(home, '.gemini', 'GEMINI.md')];

  for (const filePath of candidates) {
    if (!filePath) continue;
    try {
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const text = fs.readFileSync(filePath, 'utf8');
        if (text.trim().length > 0) {
          return filePath;
        }
      }
    } catch {
      // 忽略无权限或损坏的候选文件
    }
  }
  return '';
}

/**
 * 归一化规则名称（去除前后空格与 .md 后缀），用于匹配与去重
 * @param {string} name 原始规则名称或文件名
 * @returns {string} 归一化后的规则名称
 */
function normalizeRuleName(name) {
  return String(name || '')
    .trim()
    .replace(/\.md$/i, '');
}

/**
 * 扫描并去重汇总当前项目与全局目录下的全部 Antigravity 规则文件
 * @param {string} [cwd] 当前工作区目录
 * @param {object} [options] 可选自定义扫描路径（主要用于单元测试隔离）
 * @param {string[]} [options.customProjectDirs] 自定义项目规则目录列表
 * @param {string} [options.customGlobalRulesDir] 自定义全局规则目录
 * @returns {Array<object>} 规则对象列表（已按项目优先于全局去重）
 */
export function listAvailableRules(cwd = '', options = {}) {
  const projectDirs = Array.isArray(options.customProjectDirs)
    ? options.customProjectDirs
    : getProjectRuleDirs(cwd);
  const globalDir =
    options.customGlobalRulesDir !== undefined
      ? options.customGlobalRulesDir
      : path.join(os.homedir(), '.gemini', 'config', 'rules');

  const roots = [
    ...projectDirs.map((dir) => ({ dir, scope: 'project' })),
    ...(globalDir ? [{ dir: globalDir, scope: 'global' }] : []),
  ];

  const byKey = new Map();
  const seenRealPaths = new Set();

  for (const root of roots) {
    if (!root.dir || !fs.existsSync(root.dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    // 同一目录内按文件名排序，保证扫描顺序稳定
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name.startsWith('.') || !entry.name.toLowerCase().endsWith('.md')) continue;
      const filePath = path.join(root.dir, entry.name);
      try {
        if (!fs.statSync(filePath).isFile()) continue;
      } catch {
        continue;
      }

      // 按真实路径去重，防止软链接或重复目录导致同一文件被重复加载
      let realPath = filePath;
      try {
        realPath = fs.realpathSync(filePath);
      } catch {
        realPath = filePath;
      }
      const realKey = process.platform === 'win32' ? realPath.toLowerCase() : realPath;
      if (seenRealPaths.has(realKey)) continue;

      const ruleName = normalizeRuleName(entry.name);
      const nameKey = ruleName.toLowerCase();
      // 同名规则严格遵循「项目优先于全局」覆盖去重
      if (byKey.has(nameKey)) continue;

      let rawContent = '';
      try {
        rawContent = fs.readFileSync(filePath, 'utf8');
      } catch {
        continue;
      }

      const parsed = parseRuleFrontmatter(rawContent);
      if (!parsed.body) continue;

      seenRealPaths.add(realKey);
      byKey.set(nameKey, {
        name: ruleName,
        scope: root.scope,
        trigger: parsed.trigger,
        description: parsed.description,
        codexDisabled: parsed.codexDisabled,
        filePath,
        body: parsed.body,
        bodyBytes: Buffer.byteLength(parsed.body, 'utf8'),
        isGlobalFallback: false,
      });
    }
  }

  return Array.from(byKey.values());
}

/**
 * 解析并构造注入给 codex-cli 的 Antigravity 约束规则提示词区块与可观测元数据
 * @param {object} options 解析选项
 * @param {string} [options.cwd] 当前项目工作区目录
 * @param {string[]} [options.explicitRules] 调用方显式指定的条件规则名称列表
 * @param {boolean} [options.autoInject=true] 是否自动扫描并注入 always_on 规则
 * @param {string[]} [options.excludedRules] 插件配置中的排除规则名称列表
 * @param {boolean} [options.includeGlobalFallback=true] 当 ~/.codex/AGENTS.md 缺失时是否允许全局 GEMINI.md 兜底
 * @param {boolean} [options.nativeFallbackEnabled=false] 是否启用了 Codex 原生 project_doc_fallback_filenames
 * @param {number} [options.inlineMaxBytes] 单条规则内联字节上限（默认 4096）
 * @param {number} [options.totalInlineMaxBytes] 全部规则总内联字节上限（默认 12288）
 * @param {string[]} [options.customProjectDirs] 测试用自定义项目规则目录
 * @param {string} [options.customGlobalRulesDir] 测试用自定义全局规则目录
 * @param {string} [options.customCodexHome] 测试用自定义 CODEX_HOME 目录
 * @param {string[]} [options.customGlobalGeminiPaths] 测试用自定义全局 GEMINI.md 路径列表
 * @returns {{ promptBlock: string, meta: object }} 规则提示词区块与结构化元数据
 */
export function resolveRulesPromptBlock(options = {}) {
  const {
    cwd = '',
    explicitRules = [],
    autoInject = true,
    excludedRules = [],
    includeGlobalFallback = true,
    nativeFallbackEnabled = false,
    inlineMaxBytes = RULE_INLINE_MAX_BYTES,
    totalInlineMaxBytes = RULE_TOTAL_INLINE_MAX_BYTES,
    customProjectDirs,
    customGlobalRulesDir,
    customCodexHome,
    customGlobalGeminiPaths,
  } = options;

  const normalizedExplicit = Array.isArray(explicitRules)
    ? Array.from(new Set(explicitRules.map(normalizeRuleName).filter(Boolean)))
    : [];
  const explicitKeySet = new Set(normalizedExplicit.map((n) => n.toLowerCase()));

  const excludedKeySet = new Set(
    (Array.isArray(excludedRules) ? excludedRules : [])
      .map(normalizeRuleName)
      .filter(Boolean)
      .map((n) => n.toLowerCase()),
  );

  // 关闭自动注入且未显式指定规则时直接返回空结果
  if (!autoInject && normalizedExplicit.length === 0) {
    return {
      promptBlock: '',
      meta: {
        inlineRules: [],
        pathRules: [],
        excludedRules: [],
        missingRules: [],
        globalFallbackUsed: false,
        nativeFallbackEnabled: Boolean(nativeFallbackEnabled),
        totalInlineBytes: 0,
      },
    };
  }

  const catalog = listAvailableRules(cwd, { customProjectDirs, customGlobalRulesDir });
  const catalogByKey = new Map(catalog.map((r) => [r.name.toLowerCase(), r]));

  const selected = [];
  const selectedKeys = new Set();
  const excludedHit = [];
  const missingRules = [];

  // 1. 先处理调用方显式传入的规则（支持 glob / model_decision / manual 按需激活）
  for (const name of normalizedExplicit) {
    const key = name.toLowerCase();
    const found = catalogByKey.get(key);
    if (!found) {
      missingRules.push(name);
      continue;
    }
    if (!selectedKeys.has(key)) {
      selectedKeys.add(key);
      selected.push({ ...found, explicit: true });
    }
  }

  // 2. 自动注入阶段：收集项目与全局 always_on 规则，并应用 codex: false 与排除名单过滤
  if (autoInject) {
    for (const rule of catalog) {
      const key = rule.name.toLowerCase();
      if (selectedKeys.has(key)) continue;
      if (rule.trigger !== 'always_on') continue;

      if (rule.codexDisabled || excludedKeySet.has(key)) {
        excludedHit.push(rule.name);
        continue;
      }

      selectedKeys.add(key);
      selected.push({ ...rule, explicit: false });
    }
  }

  // 3. 全局主规则兜底：仅在 ~/.codex/AGENTS.md 缺失或为空时启用全局 GEMINI.md
  let globalFallbackUsed = false;
  if (autoInject && includeGlobalFallback && !hasCodexGlobalAgentsMd(customCodexHome)) {
    const fallbackPath = resolveGlobalGeminiFallbackPath(customGlobalGeminiPaths);
    if (fallbackPath) {
      try {
        const raw = fs.readFileSync(fallbackPath, 'utf8');
        const parsed = parseRuleFrontmatter(raw);
        if (parsed.body && !parsed.codexDisabled && !excludedKeySet.has('gemini')) {
          globalFallbackUsed = true;
          selected.push({
            name: 'global-GEMINI',
            scope: 'global',
            trigger: 'always_on',
            description: 'Antigravity 全局主规则兜底（本机未检测到 ~/.codex/AGENTS.md）',
            codexDisabled: false,
            filePath: fallbackPath,
            body: parsed.body,
            bodyBytes: Buffer.byteLength(parsed.body, 'utf8'),
            explicit: false,
            isGlobalFallback: true,
          });
        }
      } catch {
        // 兜底文件读取失败时不阻断主流程
      }
    }
  }

  if (selected.length === 0) {
    return {
      promptBlock: '',
      meta: {
        inlineRules: [],
        pathRules: [],
        excludedRules: excludedHit,
        missingRules,
        globalFallbackUsed,
        nativeFallbackEnabled: Boolean(nativeFallbackEnabled),
        totalInlineBytes: 0,
      },
    };
  }

  // 4. 稳定排序：项目优先于全局，非兜底优先于兜底，同层内显式优先于自动，最后按名称字典序
  selected.sort((a, b) => {
    const scopeRank = (item) => (item.scope === 'project' ? 0 : item.isGlobalFallback ? 2 : 1);
    const diffScope = scopeRank(a) - scopeRank(b);
    if (diffScope !== 0) return diffScope;
    const diffExplicit = (a.explicit ? 0 : 1) - (b.explicit ? 0 : 1);
    if (diffExplicit !== 0) return diffExplicit;
    return a.name.localeCompare(b.name);
  });

  // 5. 分级预算分配：常规规则全文内联，超单条上限或超总预算自动降级为只读路径
  const inlineItems = [];
  const pathItems = [];
  let totalInlineBytes = 0;

  for (const item of selected) {
    const withinSingle = item.bodyBytes <= inlineMaxBytes;
    const withinTotal = totalInlineBytes + item.bodyBytes <= totalInlineMaxBytes;
    if (withinSingle && withinTotal) {
      inlineItems.push(item);
      totalInlineBytes += item.bodyBytes;
    } else {
      pathItems.push(item);
    }
  }

  const sections = [
    '## 必须遵守的 Antigravity 约束规则',
    '以下规则来自当前项目或全局 Antigravity 配置，请严格遵守其中的编码规范、架构边界与工程约束；若规则中包含仅适用于对话界面的交互约定（如改对话标题、口语回复格式等），在非交互执行模式下可忽略。',
  ];

  if (inlineItems.length > 0) {
    for (const item of inlineItems) {
      const scopeLabel = item.scope === 'project' ? '项目规则' : '全局规则';
      const extraTag = item.explicit ? ' / 显式指定' : item.isGlobalFallback ? ' / 全局兜底' : '';
      sections.push('', `### [${scopeLabel}${extraTag}] ${item.name}`, item.body);
    }
  }

  if (pathItems.length > 0) {
    sections.push(
      '',
      '### 额外规则文件（超出内联预算，请按需只读查阅，禁止修改规则源文件）',
    );
    for (const item of pathItems) {
      const scopeLabel = item.scope === 'project' ? '项目规则' : '全局规则';
      const descPart = item.description ? ` — ${item.description}` : '';
      sections.push(`- **${item.name}**（${scopeLabel}，${item.bodyBytes} B）${descPart}：${item.filePath}`);
    }
  }

  // 记录显式指定的额外信息便于调用方核对
  void explicitKeySet;

  return {
    promptBlock: `${sections.join('\n')}\n\n`,
    meta: {
      inlineRules: inlineItems.map((i) => i.name),
      pathRules: pathItems.map((i) => i.name),
      excludedRules: excludedHit,
      missingRules,
      globalFallbackUsed,
      nativeFallbackEnabled: Boolean(nativeFallbackEnabled),
      totalInlineBytes,
    },
  };
}
