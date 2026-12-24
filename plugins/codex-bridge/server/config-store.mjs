import fs from 'node:fs';
import path from 'node:path';

/** 允许的沙箱安全模式白名单，禁止透传 danger-full-access */
export const ALLOWED_SANDBOX_MODES = ['read-only', 'workspace-write'];

/** 自动模式仅在长连接初始化失败时允许切换引擎。 */
export const ALLOWED_ENGINES = ['auto', 'app-server', 'exec'];

/** 允许透传的推理强度（思考强度）档位白名单，覆盖本机 Codex 模型支持范围 */
export const ALLOWED_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/**
 * 清洗推理强度取值；空值或非法值统一归为空字符串（表示继承 ~/.codex/config.toml 默认值）
 * @param {string|undefined|null} value 原始推理强度
 * @returns {string} 合法推理强度或空字符串
 */
export function sanitizeReasoningEffort(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return ALLOWED_REASONING_EFFORTS.includes(normalized) ? normalized : '';
}

/** 内置默认任务预设列表 */
export const DEFAULT_PRESETS = [
  {
    id: 'readonly-research',
    name: '只读调研',
    description: '只读分析代码结构、定位问题根因或给出改造方案，不修改任何文件。',
    mode: 'exec',
    sandbox: 'read-only',
    worktree: false,
    model: '',
    timeoutSec: 240,
    promptPrefix: '请仅做只读分析，不要修改工作区文件。请给出清晰的结论、涉及的关键文件路径及原因说明。\n\n',
  },
  {
    id: 'daily-coding',
    name: '日常写码',
    description: '在当前工作区直接实现需求或修复 Bug，完成后由主模型进行 diff 验收。',
    mode: 'exec',
    sandbox: 'workspace-write',
    worktree: false,
    model: '',
    timeoutSec: 360,
    promptPrefix: '',
  },
  {
    id: 'worktree-refactor',
    name: 'Worktree 隔离大改',
    description: '在独立 Git worktree 中执行高风险重构或实验性改造，避免污染当前分支。',
    mode: 'exec',
    sandbox: 'workspace-write',
    worktree: true,
    model: '',
    timeoutSec: 480,
    promptPrefix: '',
  },
  {
    id: 'adversarial-review',
    name: '对抗性代码审查',
    description: '以严格挑刺视角审查未提交改动，重点挖掘边界条件、并发风险与安全隐患。',
    mode: 'review',
    sandbox: 'read-only',
    worktree: false,
    model: '',
    timeoutSec: 240,
    promptPrefix:
      '请以严格、审慎的对抗性视角审查当前改动，重点排查逻辑漏洞、边界条件、并发竞态、异常处理遗漏以及安全风险，按严重程度分级列出问题并给出修复建议。',
  },
];

/**
 * 限制静默超时秒数在合法范围内；传入 0 表示显式关闭静默卡死检测
 * @param {number|string|undefined} value 输入值
 * @param {number} [fallback=90] 兜底值
 * @returns {number} 合法静默超时秒数（0 或 [15, 1800]）
 */
export function clampIdleTimeout(value, fallback = 90) {
  if (value === 0 || value === '0') {
    return 0;
  }
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  if (parsed === 0) {
    return 0;
  }
  return Math.max(15, Math.min(1800, Math.round(parsed)));
}

/**
 * 限制同步软等待时间，保留零值和小数秒，避免等待超过调用方指定的上限。
 * @param {number|string} value 输入秒数
 * @param {number} fallback 输入缺失或无效时使用的默认秒数
 * @returns {number} 介于 0 和 150 之间的秒数
 */
export function clampSyncWait(value, fallback = 90) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return fallback;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? Math.max(0, Math.min(150, seconds)) : fallback;
}

/**
 * 构造插件默认配置对象
 * @returns {object} 默认配置
 */
export function createDefaultConfig() {
  return {
    version: 1,
    engine: 'auto',
    defaultModel: '',
    defaultReasoningEffort: '',
    defaultSandbox: 'workspace-write',
    defaultWorktree: false,
    defaultTimeoutSec: 300,
    defaultIdleTimeoutSec: 90,
    defaultSyncWaitSec: 90,
    enableHooks: true,
    slimRuntime: true,
    ephemeral: false,
    autoCancelOnStall: false,
    defaultCwd: '',
    skipGitRepoCheck: false,
    autoInjectRules: true,
    excludedRules: [],
    presets: structuredClone(DEFAULT_PRESETS),
  };
}

/**
 * 校验并清洗单条预设对象，确保字段类型和沙箱权限符合安全约束
 * @param {object} raw 原始预设输入
 * @param {number} index 数组下标（用于兜底生成 ID）
 * @returns {object} 清洗后的预设对象
 */
function sanitizePreset(raw, index) {
  const id = String(raw?.id || `preset-${index + 1}`).trim();
  const name = String(raw?.name || id).trim();
  const mode = raw?.mode === 'review' ? 'review' : 'exec';
  const sandbox = ALLOWED_SANDBOX_MODES.includes(raw?.sandbox)
    ? raw.sandbox
    : mode === 'review'
      ? 'read-only'
      : 'workspace-write';
  const timeoutSec = clampTimeout(raw?.timeoutSec, 300);

  return {
    id,
    name,
    description: String(raw?.description || '').trim(),
    mode,
    sandbox,
    worktree: mode === 'exec' ? Boolean(raw?.worktree) : false,
    model: String(raw?.model || '').trim(),
    reasoningEffort: sanitizeReasoningEffort(raw?.reasoningEffort),
    timeoutSec,
    promptPrefix: String(raw?.promptPrefix || ''),
    schemaPreset: String(raw?.schemaPreset || '').trim(),
  };
}

/**
 * 限制超时秒数在安全区间内（30 秒至 1800 秒）
 * @param {number|string|undefined} value 输入值
 * @param {number} fallback 兜底值
 * @returns {number} 合法超时秒数
 */
export function clampTimeout(value, fallback = 300) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.max(30, Math.min(1800, Math.round(parsed)));
}

/**
 * 插件独立配置持久化存储（读写 ${PLUGIN_DATA}/config.json，不修改 ~/.codex/config.toml）
 */
export class ConfigStore {
  /**
   * @param {string} dataDir 插件持久化数据目录
   */
  constructor(dataDir) {
    const resolvedDir = String(dataDir || '').trim();
    if (!resolvedDir) {
      throw new Error('ConfigStore 需要非空的持久化数据目录 dataDir');
    }
    this.dataDir = path.resolve(resolvedDir);
    this.filePath = path.join(this.dataDir, 'config.json');
    this.config = this.#loadFromDisk();
  }

  /**
   * 从磁盘加载配置；若不存在或损坏则回退为默认配置
   * @returns {object} 当前生效配置
   */
  #loadFromDisk() {
    try {
      if (!fs.existsSync(this.filePath)) {
        // 首次启动就提供配置给只读 Hook，排他创建可避免覆盖其他实例刚保存的配置。
        fs.mkdirSync(this.dataDir, { recursive: true });
        try {
          fs.writeFileSync(this.filePath, JSON.stringify(createDefaultConfig(), null, 2), { flag: 'wx' });
        } catch (err) {
          if (err.code !== 'EEXIST') throw err;
        }
      }
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      return this.#mergeAndSanitize(raw);
    } catch {
      return createDefaultConfig();
    }
  }

  /**
   * 合并外部输入并执行严格字段校验
   * @param {object} input 待合并的配置对象
   * @returns {object} 合法的完整配置对象
   */
  #mergeAndSanitize(input) {
    const base = createDefaultConfig();
    const merged = { ...base, ...(input && typeof input === 'object' ? input : {}) };
    if (!ALLOWED_ENGINES.includes(merged.engine)) merged.engine = base.engine;

    // 强制校验默认沙箱白名单，防止危险权限写入配置
    if (!ALLOWED_SANDBOX_MODES.includes(merged.defaultSandbox)) {
      merged.defaultSandbox = base.defaultSandbox;
    }

    merged.defaultModel = String(merged.defaultModel || '').trim();
    merged.defaultReasoningEffort = sanitizeReasoningEffort(merged.defaultReasoningEffort);
    merged.defaultWorktree = Boolean(merged.defaultWorktree);
    merged.defaultTimeoutSec = clampTimeout(merged.defaultTimeoutSec, base.defaultTimeoutSec);
    merged.defaultSyncWaitSec = clampSyncWait(merged.defaultSyncWaitSec, base.defaultSyncWaitSec);
    // 仅接受明确的布尔值，避免旧配置中的字符串意外开启临时会话。
    for (const key of ['enableHooks', 'slimRuntime', 'ephemeral']) {
      if (typeof merged[key] !== 'boolean') merged[key] = base[key];
    }
    merged.defaultIdleTimeoutSec = clampIdleTimeout(
      merged.defaultIdleTimeoutSec,
      base.defaultIdleTimeoutSec,
    );
    merged.autoCancelOnStall = Boolean(merged.autoCancelOnStall);
    merged.defaultCwd = String(merged.defaultCwd || '').trim();
    // 只有明确的布尔值 true 才允许绕过仓库检查。
    merged.skipGitRepoCheck = merged.skipGitRepoCheck === true;
    // 默认开启 Antigravity 约束规则自动透传，仅在显式配置为 false 时关闭
    merged.autoInjectRules = merged.autoInjectRules !== undefined ? Boolean(merged.autoInjectRules) : true;
    // 清洗排除规则名单（兼容数组或逗号/换行分隔字符串，去重保序）
    const rawExcluded = Array.isArray(merged.excludedRules)
      ? merged.excludedRules
      : typeof merged.excludedRules === 'string'
        ? merged.excludedRules.split(/[\r\n,，]+/)
        : [];
    merged.excludedRules = Array.from(
      new Set(
        rawExcluded
          .map((item) => String(item || '').trim().replace(/\.md$/i, ''))
          .filter(Boolean),
      ),
    );

    if (Array.isArray(merged.presets) && merged.presets.length > 0) {
      merged.presets = merged.presets.map((item, idx) => sanitizePreset(item, idx));
    } else {
      merged.presets = structuredClone(DEFAULT_PRESETS);
    }

    return merged;
  }

  /**
   * 获取当前配置的深拷贝
   * @returns {object} 配置对象
   */
  getConfig() {
    return structuredClone(this.config);
  }

  /**
   * 根据预设 ID 查找对应任务预设
   * @param {string|undefined} presetId 预设标识
   * @returns {object|null} 命中的预设对象或 null
   */
  getPreset(presetId) {
    if (!presetId) return null;
    return this.config.presets.find((item) => item.id === presetId) || null;
  }

  /**
   * 切换插件持久化数据目录并重新从新目录加载配置
   * @param {string} nextDataDir 新的数据目录路径
   * @returns {object} 重新加载后的完整配置
   */
  reloadFromDir(nextDataDir) {
    const resolvedDir = String(nextDataDir || '').trim();
    if (!resolvedDir) {
      throw new Error('ConfigStore 切换目录需要非空的 nextDataDir');
    }
    this.dataDir = path.resolve(resolvedDir);
    this.filePath = path.join(this.dataDir, 'config.json');
    this.config = this.#loadFromDisk();
    return this.getConfig();
  }

  /**
   * 更新配置并原子写入磁盘
   * @param {object} patch 需要更新的配置字段
   * @returns {object} 保存后的完整配置
   */
  saveConfig(patch) {
    this.config = this.#mergeAndSanitize({
      ...this.config,
      ...(patch && typeof patch === 'object' ? patch : {}),
    });
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tempPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(this.config, null, 2), 'utf8');
    fs.renameSync(tempPath, this.filePath);
    return this.getConfig();
  }
}
