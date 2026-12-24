#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ALLOWED_ENGINES, ALLOWED_REASONING_EFFORTS, ConfigStore, clampSyncWait } from './config-store.mjs';
import { resolveDataDirState, switchStorageDataDir } from './data-dir.mjs';
import { JobStore, normalizeWritePath } from './job-store.mjs';
import { shutdownAppServer } from './app-server-client.mjs';
import { executeCodexTask, forkCodexTask, resolveForkParent, steerCodexJob, rollbackCodexJob, runCodexDoctor } from './codex-runner.mjs';
import { fetchLiveCodexRateLimits, readCodexProfile } from './codex-account.mjs';
import { listAvailableSkills, resolveSkillsPromptBlock } from './skill-resolver.mjs';
import { resolveRulesPromptBlock } from './rule-resolver.mjs';
import { listSchemaPresetNames, resolveOutputSchema } from './schema-presets.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

/** MCP App UI 资源 URI 与 MIME 类型（遵循 SEP-1865） */
export const UI_RESOURCE_URI = 'ui://codex-bridge/app.html';
export const UI_RESOURCE_MIME = 'text/html;profile=mcp-app';

/** 单文件 UI HTML 内存缓存（按路径与 mtime 校验，避免每次打开侧边栏重复从磁盘读取） */
let cachedUiHtml = { path: '', mtimeMs: 0, content: '' };

/**
 * 读取打包后的 MCP App 单文件 HTML，支持环境变量热覆盖以便开发调试
 * @returns {string} 完整 HTML 字符串
 */
function loadUiHtml() {
  const overridePath = process.env.CODEX_BRIDGE_UI_HTML;
  const htmlPath = overridePath
    ? path.resolve(overridePath)
    : path.join(PLUGIN_ROOT, 'ui', 'dist', 'index.html');

  if (!fs.existsSync(htmlPath)) {
    return `<!doctype html><html lang="zh-CN"><body><p style="font-family:sans-serif;padding:16px;">Codex 指挥台前端尚未构建，请在插件目录运行 <code>npm run build:ui</code>。</p></body></html>`;
  }
  try {
    const mtimeMs = fs.statSync(htmlPath).mtimeMs;
    if (cachedUiHtml.path === htmlPath && cachedUiHtml.mtimeMs === mtimeMs && cachedUiHtml.content) {
      return cachedUiHtml.content;
    }
    const content = fs.readFileSync(htmlPath, 'utf8');
    cachedUiHtml = { path: htmlPath, mtimeMs, content };
    return content;
  } catch {
    return fs.readFileSync(htmlPath, 'utf8');
  }
}

let storageState = resolveDataDirState({
  argv: process.argv.slice(2),
  env: process.env,
  allowCreate: true,
  verifyWritable: true,
});
const configStore = new ConfigStore(storageState.activeDataDir);
const jobStore = new JobStore(storageState.activeDataDir);

/**
 * 构造返回给前端展示的存储目录元信息快照
 * @returns {object} 存储位置状态摘要
 */
function getPublicStorageInfo() {
  return {
    activeDataDir: storageState.activeDataDir,
    defaultDataDir: storageState.defaultDataDir,
    configuredCustomDir: storageState.configuredCustomDir,
    isCustom: Boolean(storageState.isCustom),
    locked: Boolean(storageState.locked),
    lockSource: storageState.lockSource || '',
    lockReason: storageState.lockReason || '',
    fallbackWarning: storageState.fallbackWarning || '',
  };
}
/** 启动互斥和运行中写入保护仅覆盖当前 MCP 服务实例，多个进程之间不共享锁。 */
const startingWrites = new Map();
const groupProperty = { type: 'string', description: '任务组标识，最多保留 80 个字符' };
const jobIdsProperty = { type: 'array', items: { type: 'string' }, minItems: 1, description: '目标任务 ID 列表' };
const concurrentWriteProperty = { type: 'boolean', description: '显式允许同目录并发写入，默认禁止，优先使用独立工作树' };

const engineProperty = { type: 'string', enum: ALLOWED_ENGINES, description: '覆盖全局引擎，auto 在长连接启动失败时回退到 exec' };

/** 任务工具共享软等待和精简启动契约，临时会话仅适用于新任务。 */
const runtimeProperties = {
  group_id: groupProperty,
  phase: { type: 'string', description: '当前任务阶段，最多保留 60 个字符，返工时需重新指定' },
  slim_runtime: { type: 'boolean', description: '精简启动，屏蔽桌面端 MCP、插件与记忆，默认开启，不兼容时自动回退' },
  sync_wait_sec: {
    type: 'number', minimum: 0, maximum: 150,
    description: '同步等待上限秒数，默认 90，传 0 立即返回。超时后任务继续在后台运行。',
  },
};
const ephemeralProperty = { type: 'boolean', description: '启用临时会话，默认关闭。启用后无法通过 codex_resume 续聊。' };

/**
 * 定义全部暴露给 Antigravity 模型与 MCP App 的工具清单
 */
const TOOLS = [
  {
    name: 'open_codex_console',
    title: 'Codex 指挥台',
    description:
      '打开 Codex Bridge 可视化配置与任务指挥台（支持右侧边栏与左侧全屏），查看当前配置、任务队列与本机 codex-cli 状态。',
    inputSchema: {
      type: 'object',
      properties: {
        focusTab: {
          type: 'string',
          enum: ['dispatch', 'monitor', 'settings'],
          description: '打开面板时默认聚焦的标签页',
        },
        jobId: {
          type: 'string',
          description: '需要高亮查看的任务 ID（可选）',
        },
        cwd: {
          type: 'string',
          description: '当前项目工作区根目录绝对路径（可选，用于在任务监工中自动定位到当前项目）',
        },
        conversation_id: {
          type: 'string',
          description: '当前 Antigravity 对话 ID（可选，传入后右侧边栏默认按当前对话隔离展示任务）',
        },
        conversation_title: {
          type: 'string',
          description: '当前对话的简短标题或摘要（可选，便于展示）',
        },
      },
    },
    _meta: {
      ui: {
        resourceUri: UI_RESOURCE_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Codex 指挥台' },
          { type: 'global', title: 'Codex 指挥台' },
        ],
      },
    },
  },
  {
    name: 'codex_doctor',
    title: '检查 Codex CLI 状态',
    description: '检测本机 codex-cli 的安装路径、版本号以及 codex doctor 登录与运行环境诊断结果。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: { visibility: ['model', 'app'] },
    },
  },
  {
    name: 'codex_exec',
    title: '派发 Codex 执行任务',
    description:
      '调用本地 codex-cli 非交互执行编码、重构或只读调研任务。提示词通过 stdin 传入，返回 thread_id、最终总结、改动文件列表或后台 job_id。',
    inputSchema: {
      type: 'object',
      required: ['prompt', 'cwd'],
      properties: {
        prompt: { type: 'string', description: '发给 GPT（Codex）的清晰任务指令' },
        cwd: { type: 'string', description: '目标工作区根目录绝对路径' },
        preset_id: { type: 'string', description: '可选：引用插件配置中的任务预设 ID' },
        model: { type: 'string', description: '可选：覆盖默认 GPT 模型名称，留空则继承本地配置' },
        reasoning_effort: {
          type: 'string',
          enum: [...ALLOWED_REASONING_EFFORTS],
          description: '可选：动态指定推理强度（简单改动用 low/medium，复杂排障用 high/xhigh/max/ultra）',
        },
        sandbox: {
          type: 'string',
          enum: ['read-only', 'workspace-write'],
          description: '沙箱权限级别：read-only（只读）或 workspace-write（允许修改工作区）',
        },
        worktree: { type: 'boolean', description: '是否在独立 Git worktree 中执行任务' },
        engine: engineProperty,
        allow_concurrent_write: concurrentWriteProperty,
        ...runtimeProperties,
        ephemeral: ephemeralProperty,
        background: {
          type: 'boolean',
          description: '是否后台异步执行（true 时立即返回 job_id，通过 codex_job_status 轮询）',
        },
        timeout_sec: { type: 'number', description: '超时秒数（30-1800）' },
        idle_timeout_sec: {
          type: 'number',
          description: '可选：静默卡死检测秒数（默认继承配置 90，传 0 可关闭；超时默认软告警并提前唤醒 waitForJob）',
        },
        auto_cancel_on_stall: {
          type: 'boolean',
          description: '可选：静默超时时是否自动终止子进程（默认 false，仅软告警不杀进程）',
        },
        output_schema: {
          type: 'object',
          description: '可选：自定义 JSON Schema 对象，约束 Codex 输出可机读的结构化结果（优先级高于 schema_preset）',
        },
        schema_preset: {
          type: 'string',
          enum: listSchemaPresetNames(),
          description: '可选：引用内置结构化输出契约（code-change / review-findings / research-brief）',
        },
        skip_git_repo_check: { type: 'boolean', description: '允许在非 Git 仓库目录中运行' },
        skills: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：需要透传给 GPT 的技能名称列表（如 ["rpx-to-ureport"]），服务端会自动解析并注入 SKILL.md 与 scripts/references 只读绝对路径',
        },
        rules: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：需要显式透传的条件约束规则名称列表（用于按需激活 glob / model_decision / manual 规则）',
        },
        inject_rules: {
          type: 'boolean',
          description: '可选：是否启用 Antigravity 约束规则自动透传与项目 GEMINI.md 原生回退（默认继承插件配置 autoInjectRules）',
        },
        add_dirs: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：额外允许 GPT 写入的目录绝对路径列表（透传 --add-dir，仅在确需跨目录写入时显式使用）',
        },
        conversation_id: {
          type: 'string',
          description: '强烈建议传入：所属 Antigravity 对话 ID，用于右侧边栏严格按当前对话隔离任务',
        },
        conversation_title: {
          type: 'string',
          description: '可选：所属对话简短标题',
        },
        project_name: {
          type: 'string',
          description: '可选：所属多文件夹项目名称，用于在全局指挥台将同项目的多个子仓库目录归为同一分组',
        },
        source: {
          type: 'string',
          enum: ['model', 'manual'],
          description: '任务来源标识（主模型派发或面板手动直发）',
        },
      },
    },
    _meta: {
      ui: { visibility: ['model', 'app'] },
    },
  },
  {
    name: 'codex_resume',
    title: '继续已有 Codex 会话',
    description: '基于已有 thread_id（或最近一次会话）向 Codex 追问或要求针对验收意见进行返工修改。',
    inputSchema: {
      type: 'object',
      required: ['prompt', 'cwd'],
      properties: {
        prompt: { type: 'string', description: '追问或返工修改指令' },
        cwd: { type: 'string', description: '目标工作区根目录绝对路径' },
        thread_id: { type: 'string', description: '要继续的 Codex 会话 thread_id' },
        use_last: { type: 'boolean', description: '为 true 或未指定有效 thread_id 时继续最近一次会话，优先于 thread_id' },
        skip_git_repo_check: { type: 'boolean', description: '明确允许在非 Git 目录续聊' },
        engine: engineProperty,
        allow_concurrent_write: concurrentWriteProperty,
        ...runtimeProperties,
        model: { type: 'string', description: '可选：覆盖模型名称' },
        reasoning_effort: { type: 'string', enum: [...ALLOWED_REASONING_EFFORTS] },
        background: { type: 'boolean', description: '是否后台异步执行' },
        timeout_sec: { type: 'number', description: '超时秒数（30-1800）' },
        idle_timeout_sec: {
          type: 'number',
          description: '可选：静默卡死检测秒数（默认继承配置 90，传 0 可关闭）',
        },
        auto_cancel_on_stall: {
          type: 'boolean',
          description: '可选：静默超时时是否自动终止子进程（默认 false）',
        },
        rules: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：返工时新命中的条件约束规则名称列表（resume 默认不重复注入 always_on，仅追加显式指定的规则）',
        },
        conversation_id: { type: 'string', description: '可选：所属 Antigravity 对话 ID（留空时自动从原 thread_id 任务继承）' },
        conversation_title: { type: 'string', description: '可选：所属对话简短标题' },
        project_name: { type: 'string', description: '可选：所属多文件夹项目名称（留空时自动从原任务继承）' },
        source: { type: 'string', enum: ['model', 'manual'] },
      },
    },
    _meta: {
      ui: { visibility: ['model', 'app'] },
    },
  },
  {
    name: 'codex_review',
    title: '调用 Codex 代码审查',
    description: '调用本地 codex review 对未提交改动、分支差异或指定提交执行只读代码审查。',
    inputSchema: {
      type: 'object',
      required: ['cwd'],
      properties: {
        cwd: { type: 'string', description: '目标 Git 仓库目录绝对路径' },
        mode: {
          type: 'string',
          enum: ['uncommitted', 'base', 'commit'],
          description: '审查范围：uncommitted（未提交改动）、base（对比分支）或 commit（指定提交）',
        },
        base_branch: { type: 'string', description: '当 mode=base 时指定基准分支名' },
        commit_sha: { type: 'string', description: '当 mode=commit 时指定提交哈希' },
        preset_id: { type: 'string', description: '可选：引用插件配置中的审查预设 ID（如 adversarial-review）' },
        prompt: { type: 'string', description: '可选：自定义审查重点或对抗性审查指令' },
        ...runtimeProperties,
        ephemeral: ephemeralProperty,
        model: { type: 'string', description: '可选：覆盖模型名称' },
        reasoning_effort: { type: 'string', enum: [...ALLOWED_REASONING_EFFORTS] },
        background: { type: 'boolean', description: '是否后台异步执行' },
        timeout_sec: { type: 'number', description: '超时秒数（30-1800）' },
        idle_timeout_sec: {
          type: 'number',
          description: '可选：静默卡死检测秒数（默认继承配置 90，传 0 可关闭）',
        },
        auto_cancel_on_stall: {
          type: 'boolean',
          description: '可选：静默超时时是否自动终止子进程（默认 false）',
        },
        output_schema: {
          type: 'object',
          description: '可选：自定义 JSON Schema 对象，约束审查输出结构（优先级高于 schema_preset）',
        },
        schema_preset: {
          type: 'string',
          enum: listSchemaPresetNames(),
          description: '可选：引用内置结构化输出契约（code-change / review-findings / research-brief）',
        },
        skills: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：需要作为审查参考挂载的技能名称列表',
        },
        rules: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：需要显式透传给代码审查的条件约束规则名称列表',
        },
        inject_rules: {
          type: 'boolean',
          description: '可选：是否启用 Antigravity 约束规则自动透传与项目 GEMINI.md 原生回退（默认继承插件配置 autoInjectRules）',
        },
        conversation_id: { type: 'string', description: '强烈建议传入：所属 Antigravity 对话 ID' },
        conversation_title: { type: 'string', description: '可选：所属对话简短标题' },
        project_name: { type: 'string', description: '可选：所属多文件夹项目名称' },
        source: { type: 'string', enum: ['model', 'manual'] },
      },
    },
    _meta: {
      ui: { visibility: ['model', 'app'] },
    },
  },
  {
    name: 'codex_job_status',
    title: '查询 Codex 任务状态',
    description:
      '按 job_id、job_ids 或 group_id 查询并确认通知。列表与分组同时指定时取交集。无参仅列出最近任务。',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: '要查询的任务 ID；留空则返回最近任务列表' },
        job_ids: jobIdsProperty,
        group_id: groupProperty,
        wait_mode: {
          type: 'string', enum: ['any', 'all'], default: 'any',
          description: '批量等待任一运行中任务结束或新停滞（any），或等待全部任务结束（all）',
        },
        wait_sec: {
          type: 'number',
          description: '可选：服务端最大阻塞等待秒数（0-180），任务完成时立即返回',
        },
      },
    },
    _meta: {
      ui: { visibility: ['model', 'app'] },
    },
  },
  {
    name: 'codex_job_steer',
    title: '纠正运行中的 Codex 任务',
    description: '向 app-server 当前活跃轮次追加指令，任务结束后请使用 codex_resume。',
    inputSchema: {
      type: 'object', required: ['job_id', 'prompt'],
      properties: { job_id: { type: 'string', minLength: 1 }, prompt: { type: 'string', minLength: 1 } },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'codex_job_cancel',
    title: '终止运行中的 Codex 任务',
    description: '按单个 ID、ID 列表或分组终止运行中的任务。长连接优先软中断并保留线程编号，三种选择器只能传一种。',
    inputSchema: {
      type: 'object',
      oneOf: [{ required: ['job_id'] }, { required: ['job_ids'] }, { required: ['group_id'] }],
      properties: {
        job_id: { type: 'string', description: '要终止的任务 ID' },
        job_ids: jobIdsProperty,
        group_id: groupProperty,
      },
    },
    _meta: {
      ui: { visibility: ['model', 'app'] },
    },
  },
  {
    name: 'codex_job_rollback',
    title: '安全回滚 Codex 任务改动',
    description:
      '依据任务启动前自动拍摄的无侵入 Git 快照，精准还原指定 job_id 触碰的文件并删除本次新建文件，保留用户原有未提交修改；默认检测二次手工修改冲突防误覆盖。',
    inputSchema: {
      type: 'object',
      required: ['job_id'],
      properties: {
        job_id: { type: 'string', description: '要回滚的任务 ID' },
        force: {
          type: 'boolean',
          description: '可选：当检测到文件在任务结束后被用户二次手工修改时，是否仍强制覆盖回滚（默认 false）',
        },
      },
    },
    _meta: {
      ui: { visibility: ['model', 'app'] },
    },
  },
  {
    name: 'app_get_dashboard_state',
    title: '拉取指挥台状态（仅 UI）',
    description: '供 MCP App 前端拉取当前配置、预设列表与任务状态（支持按会话过滤、摘要瘦身与按需分段补充）。',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: { type: 'string', description: '可选：仅返回该对话及 bound_job_ids 内的任务' },
        bound_job_ids: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：侧边栏已绑定的任务 ID 列表',
        },
        selected_job_id: { type: 'string', description: '可选：当前选中的任务 ID（摘要模式下仅对该任务返回完整详情）' },
        cwd: { type: 'string', description: '可选：当前项目目录（用于在 include_skills 为 true 时扫描项目级技能）' },
        summary_only: { type: 'boolean', description: '可选：对非选中任务裁剪大文本与时间线以减小 IPC 载荷' },
        include_selected_detail: {
          type: 'boolean',
          description: '可选：summary_only 为 true 时是否保留选中任务的完整详情（默认 true；首屏列表拉取可传 false 全量摘要）',
        },
        include_jobs: { type: 'boolean', description: '可选：是否附带任务列表（默认 true；仅补拉技能或档案时可传 false）' },
        include_skills: { type: 'boolean', description: '可选：是否附带本机可用技能列表（默认 true）' },
        include_profile: { type: 'boolean', description: '可选：是否附带 codexProfile（默认 true）' },
        profile_mode: {
          type: 'string',
          enum: ['fast', 'full'],
          description: '可选：codexProfile 读取模式，fast 跳过冷启动 .jsonl 扫盘，默认 full',
        },
      },
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'app_save_config',
    title: '保存插件配置（仅 UI）',
    description: '保存插件独立默认参数与任务预设到插件数据目录。',
    inputSchema: {
      type: 'object',
      properties: {
        config: { type: 'object', description: '待保存的配置补丁对象' },
      },
      required: ['config'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'app_set_data_dir',
    title: '设置插件数据存储目录（仅 UI）',
    description: '自定义或恢复默认插件数据存储目录，支持安全迁移存量配置与任务历史，并同步更新引导指针。',
    inputSchema: {
      type: 'object',
      properties: {
        target_dir: { type: 'string', description: '目标存储目录绝对路径（reset 为 true 时可省略）' },
        reset: { type: 'boolean', description: '为 true 时恢复到默认插件数据目录' },
        mode: {
          type: 'string',
          enum: ['migrate', 'switch'],
          description: 'migrate 复制当前数据并切换（默认）；switch 直接使用目标目录已有数据或初始化新目录',
        },
        overwrite: {
          type: 'boolean',
          description: '目标目录已存在 config.json 或 jobs.json 时是否显式允许覆盖迁移（默认 false）',
        },
      },
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'app_delete_job',
    title: '清理历史任务（仅 UI）',
    description: '删除单条或全部非运行中的历史任务记录（支持按对话 ID 或项目目录筛选清理）。',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: '任务 ID，或传 ALL_FINISHED 清空所有已结束任务' },
        cwd: { type: 'string', description: '可选：仅清空指定项目目录下的已结束任务' },
        cwds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：仅清空指定多文件夹项目分组内多个目录的已结束任务',
        },
        project_name: { type: 'string', description: '可选：仅清空指定显式项目名称下的已结束任务' },
        conversation_id: { type: 'string', description: '可选：仅清空指定对话下的已结束任务' },
        job_ids: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：仅清空指定任务 ID 集合内的已结束任务（可与 conversation_id 联合使用）',
        },
        unbound_only: {
          type: 'boolean',
          description: '可选：仅删除未归属任何对话（conversationId 为空）的已结束任务，防止误删其他对话记录',
        },
      },
      required: ['job_id'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'app_refresh_usage',
    title: '云端实时刷新用量（仅 UI）',
    description: '通过本地 codex app-server 向云端实时查询最新的 5 小时与 7 天周用量，不消耗对话配额。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'app_bind_job_conversation',
    title: '认领未归属任务到当前会话（仅 UI）',
    description: '将尚未归属任何对话（conversationId 为空）的任务显式绑定到当前侧边栏会话；拒绝劫持已归属其他对话的任务。',
    inputSchema: {
      type: 'object',
      required: ['job_id', 'conversation_id'],
      properties: {
        job_id: { type: 'string', description: '待认领的未归属任务 ID' },
        conversation_id: { type: 'string', description: '目标侧边栏会话或对话 ID' },
        conversation_title: { type: 'string', description: '可选：目标会话显示标题' },
      },
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
];

// 分叉与新任务共享执行选项，父线程提供默认目录，协议仅支持长连接。
const forkProperties = { ...TOOLS.find((tool) => tool.name === 'codex_exec').inputSchema.properties };
delete forkProperties.engine;
TOOLS.push({
  name: 'codex_fork',
  title: '分叉已有 Codex 会话',
  description: '从持久会话派生独立线程并执行新任务，省略 cwd 时继承父任务目录。',
  inputSchema: {
    type: 'object', required: ['prompt'],
    oneOf: [{ required: ['job_id'] }, { required: ['thread_id'] }],
    properties: { ...forkProperties, job_id: { type: 'string' }, thread_id: { type: 'string' } },
  },
  _meta: { ui: { visibility: ['model', 'app'] } },
});

/**
 * 格式化任务摘要文本，供 Antigravity 主模型直接阅读
 * @param {object} job 任务快照
 * @param {{ includeConsoleHint?: boolean }} [options] 附加选项（后台刚启动时追加右侧边栏同步引导）
 * @returns {string} 可读摘要
 */
function formatJobTextSummary(job, options = {}) {
  const lines = [
    `任务 ID: ${job.id}`,
    `状态: ${job.status}（耗时 ${job.elapsedSec ?? 0} 秒）`,
    `模式: ${job.kind} | 引擎: ${job.engine}${job.engineFallback ? "（自动降级）" : ""} | 沙箱: ${job.sandbox}${job.worktree ? ' | Worktree 隔离' : ''}`,
    `工作目录: ${job.cwd}`,
    `运行时: ${job.slimRuntime ? '精简模式' : job.slimFallback ? '标准模式（精简启动已回退）' : '标准模式'} | ${job.ephemeral ? '临时会话（不可续聊）' : '持久会话'}`,
  ];
  if (job.handoffToBackground) lines.push('本次同步等待已结束，任务已转入后台。');
  if (job.status === 'running') {
    const latest = job.events?.at(-1);
    if (latest) lines.push(`最新进度: ${latest.title}${latest.detail ? ' — ' + latest.detail : ''}`);
    lines.push(`请调用 codex_job_status(job_id: "${job.id}") 查看后续结果。`);
  }
  if (job.threadId) lines.push(`Thread ID: ${job.threadId}`);
  if (job.stalled && job.status === 'running') {
    const lastEvent = [...(job.events || [])]
      .reverse()
      .find((ev) => ev && ev.type !== 'stall');
    const lastEvtText = lastEvent
      ? `${lastEvent.title}${lastEvent.detail ? ` (${lastEvent.detail})` : ''}`
      : '暂无前置活动记录';
    lines.push(
      `⚠️ 停滞告警: 任务已连续 ${job.idleSec ?? 0} 秒无新输出（累计触发 ${job.stallCount || 1} 次），最近活动：${lastEvtText}。请判断是继续调用 codex_job_status 等待，还是调用 codex_job_cancel 终止。`,
    );
  }
  if (job.skills?.length) {
    lines.push(`挂载技能: ${job.skills.join(', ')}`);
  }
  if (job.missingSkills?.length) {
    lines.push(`警告 - 未找到技能（已忽略）: ${job.missingSkills.join(', ')}`);
  }
  if (job.rulesMeta) {
    const ruleParts = [];
    if (job.rulesMeta.inlineRules?.length) {
      ruleParts.push(`内联(${job.rulesMeta.inlineRules.join(', ')})`);
    }
    if (job.rulesMeta.pathRules?.length) {
      ruleParts.push(`路径参考(${job.rulesMeta.pathRules.join(', ')})`);
    }
    if (job.rulesMeta.nativeFallbackEnabled) {
      ruleParts.push('原生 GEMINI.md 回退已开启');
    }
    if (job.rulesMeta.globalFallbackUsed) {
      ruleParts.push('已启用全局 GEMINI.md 兜底');
    }
    if (ruleParts.length > 0) {
      lines.push(`约束规则: ${ruleParts.join(' | ')}`);
    }
    if (job.rulesMeta.missingRules?.length) {
      lines.push(`警告 - 未找到约束规则（已忽略）: ${job.rulesMeta.missingRules.join(', ')}`);
    }
  }
  if (job.rolledBack) {
    lines.push(`回滚状态: 已回滚（${job.rolledBackAt || ''}）`);
  }
  if (job.changedFiles?.length) {
    lines.push(`改动文件 (${job.changedFiles.length}): ${job.changedFiles.join(', ')}`);
  }
  if (job.gitDiffStat) {
    lines.push('', '--- Git Diff 统计 ---', job.gitDiffStat);
  }
  if (job.noChangesWarning) {
    lines.push(
      job.ephemeral
        ? '⚠️ 空改动警告: 未检测到工作区文件改动，临时会话需要新建任务返工。'
        : '⚠️ 空改动警告: 本次 workspace-write 写码任务正常退出但未检测到工作区文件改动。若 Codex 仅给出了文字建议，请立即用上述 threadId 调用 codex_resume 要求直接落盘修改。',
    );
  }
  if (job.structuredResult) {
    lines.push(
      '',
      `--- 结构化契约结果 (${job.schemaPreset || 'custom'}) ---`,
      JSON.stringify(job.structuredResult, null, 2),
    );
  } else if (job.schemaError) {
    lines.push(`⚠️ 结构化输出解析警告 (${job.schemaPreset || 'custom'}): ${job.schemaError}`);
  }
  if (job.error) lines.push(`错误信息: ${job.error}`);
  if (job.rollbackBlocked) lines.push(job.rollbackBlocked);
  if (job.lastMessage) {
    lines.push('', job.status === 'running' ? '--- Codex 最近回复 ---' : '--- Codex 最终回复 ---', job.lastMessage);
  }
  // 后台异步启动时给出温和监控提示：首次按需打开面板，已打开时指挥台会自动追踪本对话新任务
  if (options.includeConsoleHint && job.status === 'running') {
    const convHint = job.conversationId || '<当前对话ID>';
    lines.push(
      '',
      `监控提示：如本对话尚未打开右侧指挥台，可调用 open_codex_console(focusTab: "monitor", jobId: "${job.id}", cwd: "${job.cwd}", conversation_id: "${convHint}")；若面板已打开，指挥台会自动追踪本对话新任务，后续返工无需重复调用。`,
    );
  }
  return lines.join('\n');
}

/**
 * 构造标准 MCP CallToolResult（同时提供文本 content 与结构化 structuredContent）
 * @param {string} text 给模型阅读的文本
 * @param {object} structuredContent 给 MCP App 渲染的结构化数据
 * @param {boolean} isError 是否为错误结果
 * @returns {object} MCP 工具返回体
 */
function toolResult(text, structuredContent, isError = false) {
  return {
    content: [{ type: 'text', text }],
    structuredContent,
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * 统一启动后台任务，只在调用方要求时等待终态，软超时或停滞均保留运行中的进程。
 * @param {object} options 各工具已校验的执行参数
 * @param {object} args 本次工具调用的覆盖参数
 * @param {object} cfg 插件配置快照
 * @returns {Promise<object>} 含任务快照和进度摘要的 MCP 响应
 */
async function dispatchTask(options, args, cfg) {
  const syncWaitSec = args.background === true ? 0 : clampSyncWait(args.sync_wait_sec, cfg.defaultSyncWaitSec);
  const sharedWrite = options.sandbox === 'workspace-write' && options.worktree !== true;
  const key = sharedWrite ? normalizeWritePath(options.cwd) : '';
  if (sharedWrite) {
    // 等到前一个请求完成建档即可检查冲突，无需等到其子进程结束。
    while (startingWrites.has(key)) await startingWrites.get(key);
    const conflict = args.allow_concurrent_write === true ? null : jobStore.findConflictingWriteJob(options.cwd);
    if (conflict) {
      const message = `请等待任务 ${conflict.id} 结束，或使用 codex_exec 的 worktree: true 隔离写入，或改用 sandbox: "read-only"。`;
      return toolResult(`CONCURRENT_WRITE_CONFLICT：${options.cwd} 已有写任务。${message}`, {
        error: 'CONCURRENT_WRITE_CONFLICT', conflictJobId: conflict.id,
        conflictGroupId: conflict.groupId, cwd: options.cwd, message,
      }, true);
    }
  }
  const metadata = { groupId: args.group_id ?? options.groupId, phase: args.phase };
  const run = options.kind === 'fork' ? forkCodexTask : executeCodexTask;
  const startup = jobStore.withJobMetadata(metadata, () => run({
    ...options,
    engine: args.engine ?? cfg.engine,
    background: true,
    slimRuntime: typeof args.slim_runtime === 'boolean' ? args.slim_runtime : cfg.slimRuntime,
    ephemeral: options.kind !== 'resume' &&
      (typeof args.ephemeral === 'boolean' ? args.ephemeral : cfg.ephemeral),
  }, jobStore));
  // 启动失败只向本次调用报告，其他请求仍可重新检查并启动。
  if (sharedWrite) startingWrites.set(key, startup.then(() => {}, () => {}));
  let job;
  try {
    job = await startup;
  } finally {
    if (sharedWrite) startingWrites.delete(key);
  }
  if (syncWaitSec > 0) {
    job = await jobStore.waitForJob(job.id, syncWaitSec);
    // 同步响应已经展示了终态或本轮停滞，普通等待超时仍需保留后续通知。
    if (job.status !== 'running' || job.stalled) {
      job = jobStore.ackJobNotifications(job.id) || job;
    }
    if (job.status === 'running') {
      // 只记录交接，不取消进程，也不改变任务的硬超时或静默检测。
      job = jobStore.updateRuntimeFlags(job.id, { handoffToBackground: true });
    }
  }
  // 保留指挥台依赖的 job 字段，同时让调用方直接读取后续查询所需的信息。
  return toolResult(
    formatJobTextSummary(job, { includeConsoleHint: job.status === 'running' }),
    {
      job, job_id: job.id, status: job.status, elapsedSec: job.elapsedSec,
      handoffToBackground: job.handoffToBackground, latestEvent: job.events.at(-1),
    },
    job.status === 'failed',
  );
}

/** 技能列表短周期内存缓存（60 秒），避免高频轮询反复扫盘 */
const SKILLS_CACHE_TTL_MS = 60 * 1000;
const dashboardSkillsCache = new Map();

/**
 * 构建返回给前端的轻量可用技能列表（带 60 秒按目录缓存）
 * @param {string} cwd 当前项目目录（可选）
 * @returns {Array<{ name: string, description: string, scope: string }>} 轻量技能清单
 */
function getDashboardSkills(cwd = '') {
  const cacheKey = String(cwd || '').trim().toLowerCase();
  const cached = dashboardSkillsCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.items;
  }
  const items = listAvailableSkills(cwd, null, { includeSubFiles: false }).map((s) => ({
    name: s.name,
    description: s.description,
    scope: s.scope,
  }));
  dashboardSkillsCache.set(cacheKey, {
    expiresAt: Date.now() + SKILLS_CACHE_TTL_MS,
    items,
  });
  return items;
}

/**
 * 构建对话侧栏隔离感知摘要，在不穿透其他对话任务明细的前提下提示未归属任务与可切换会话
 * @param {object[]} allJobs 全量近期任务列表
 * @param {string} activeConvId 当前侧边栏绑定的对话或临时会话 ID
 * @returns {{ otherRunningCount: number, unboundJobs: object[], conversations: object[] }} 轻量隔离感知摘要
 */
function buildPaneScopeMeta(allJobs, activeConvId) {
  const cleanedActive = String(activeConvId || '').trim();
  let otherRunningCount = 0;
  let unboundTotalCount = 0;
  let unboundFinishedCount = 0;
  const unboundJobs = [];
  const convMap = new Map();

  for (const job of allJobs) {
    const jobConv = String(job.conversationId || '').trim();
    if (!jobConv) {
      unboundTotalCount += 1;
      if (job.status !== 'running') unboundFinishedCount += 1;
      if (unboundJobs.length < 12) {
        unboundJobs.push({
          id: job.id,
          status: job.status,
          kind: job.kind,
          engine: job.engine || 'exec',
          phase: job.phase || '',
          groupId: job.groupId || '',
          cwd: job.cwd || '',
          elapsedSec: job.elapsedSec ?? 0,
          updatedAt: job.updatedAt || job.createdAt || '',
          promptPreview: String(job.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 80),
        });
      }
      continue;
    }

    if (jobConv !== cleanedActive) {
      if (job.status === 'running') {
        otherRunningCount += 1;
      }
      // 仅聚合真实主对话供侧栏切换关联，不暴露其他窗口的临时 pane_ 会话
      if (!jobConv.startsWith('pane_')) {
        const existing = convMap.get(jobConv);
        const ts = job.updatedAt || job.createdAt || '';
        if (existing) {
          existing.totalCount += 1;
          if (job.status === 'running') existing.runningCount += 1;
          if (!existing.conversationTitle && job.conversationTitle) {
            existing.conversationTitle = job.conversationTitle;
          }
          if (ts > existing.latestUpdatedAt) {
            existing.latestUpdatedAt = ts;
          }
        } else {
          convMap.set(jobConv, {
            conversationId: jobConv,
            conversationTitle: String(job.conversationTitle || '').trim(),
            runningCount: job.status === 'running' ? 1 : 0,
            totalCount: 1,
            latestUpdatedAt: ts,
          });
        }
      }
    }
  }

  const conversations = Array.from(convMap.values())
    .sort((a, b) => {
      if (b.runningCount !== a.runningCount) return b.runningCount - a.runningCount;
      return String(b.latestUpdatedAt || '').localeCompare(String(a.latestUpdatedAt || ''));
    })
    .slice(0, 8);

  return {
    otherRunningCount,
    unboundTotalCount,
    unboundFinishedCount,
    unboundJobs,
    conversations,
  };
}

/**
 * 裁剪非选中任务的重字段（时间线、长提示词、大段汇报与 Diff），保留父任务定位与实时纠偏能力，降低轮询开销
 * @param {object} job 完整任务快照
 * @returns {object} 列表展示用的轻量任务摘要
 */
function summarizeJobForList(job) {
  return {
    id: job.id,
    groupId: job.groupId,
    phase: job.phase,
    kind: job.kind,
    source: job.source,
    status: job.status,
    prompt: String(job.prompt || '').slice(0, 240),
    cwd: job.cwd,
    conversationId: job.conversationId || '',
    conversationTitle: job.conversationTitle || '',
    projectName: job.projectName || '',
    presetId: job.presetId || '',
    model: job.model || '',
    sandbox: job.sandbox || '',
    worktree: Boolean(job.worktree),
    skills: Array.isArray(job.skills) ? job.skills : [],
    rulesMeta: null,
    checkpoint: job.checkpoint ? { isGitRepo: Boolean(job.checkpoint.isGitRepo) } : null,
    rolledBack: Boolean(job.rolledBack),
    rolledBackAt: job.rolledBackAt || '',
    threadId: job.threadId || '',
    engine: job.engine,
    engineFallback: job.engineFallback,
    parentThreadId: job.parentThreadId,
    parentJobId: job.parentJobId,
    canSteer: job.canSteer,
    turnId: job.turnId,
    elapsedSec: job.elapsedSec ?? 0,
    idleSec: job.idleSec ?? 0,
    idleTimeoutSec: job.idleTimeoutSec ?? 90,
    lastEventAt: job.lastEventAt || '',
    updatedAt: job.updatedAt || '',
    stalled: Boolean(job.stalled),
    stallCount: job.stallCount || 0,
    slimRuntime: Boolean(job.slimRuntime),
    slimFallback: Boolean(job.slimFallback),
    ephemeral: Boolean(job.ephemeral),
    handoffToBackground: Boolean(job.handoffToBackground),
    schemaPreset: job.schemaPreset || '',
    structuredResult: null,
    schemaError: '',
    noChangesWarning: Boolean(job.noChangesWarning),
    lastMessage: '',
    error: '',
    changedFiles: Array.isArray(job.changedFiles) ? job.changedFiles : [],
    gitDiffStat: '',
    commandsRun: [],
    events: [],
    isSummary: true,
  };
}

/**
 * 将批量查询或取消的参数解析为固定目标集，避免空选择器误命中未分组任务。
 * @param {object} args 工具参数，同时指定组和列表时仅查询交集
 * @returns {object|null} 分组与任务编号，非批量请求返回空值
 */
function resolveBatchTargets(args) {
  const groupId = String(args.group_id || '').trim().slice(0, 80);
  const ids = Array.isArray(args.job_ids) ? args.job_ids.map((id) => String(id || '').trim()).filter(Boolean) : [];
  if (!groupId) return ids.length ? { groupId, jobIds: ids } : null;
  // 活跃任务可能多于磁盘历史上限，按组操作需覆盖全部在内存中的任务。
  const groupIds = jobStore.listJobsByGroup(groupId, Infinity).map((job) => job.id);
  const members = new Set(groupIds);
  return { groupId, jobIds: Array.isArray(args.job_ids) ? ids.filter((id) => members.has(id)) : groupIds };
}

/**
 * 等待并确认本批任务的通知，返回模型可读的汇总和完整任务快照。
 * @param {object} targets 已解析的分组与任务编号
 * @param {object} args 等待模式及超时参数
 * @returns {Promise<object>} MCP 批量查询结果
 */
async function batchJobStatus({ groupId, jobIds }, args) {
  const mode = args.wait_mode ?? 'any';
  if (!['any', 'all'].includes(mode)) throw new Error('wait_mode 只能为 any 或 all');
  // 在等待结束时一次性确认并汇总，避免再次读取时明细已变而计数仍停留在旧状态。
  const result = await jobStore.waitForJobs(jobIds, args.wait_sec, mode, true);
  const { total, running, completed, failed, cancelled, stalled } = result.summary;
  const lines = [
    `${groupId ? `组 ${groupId} · ` : ''}共 ${total} 项，running ${running}，completed ${completed}，failed ${failed}，cancelled ${cancelled}，stalled ${stalled}`,
    ...result.jobs.map((job) => `- [${job.status}${job.stalled ? ' / stalled' : ''}] ${job.id} (${job.kind}, ${job.elapsedSec}s) ${job.phase} ${job.cwd}`),
  ];
  if (result.timedOut) lines.push('本次等待已超时，运行中的任务仍在继续。');
  if (result.missingJobIds.length) lines.push(`未找到任务 ${result.missingJobIds.join(', ')}`);
  return toolResult(lines.join('\n'), { groupId, ...result });
}

/**
 * 校验 MCP 工具参数和对话范围，并将调用分发到对应的后端模块
 * @param {string} name 工具名
 * @param {object} args 调用参数
 * @returns {Promise<object>} MCP CallToolResult
 */
async function handleToolCall(name, args = {}) {
  try {
    switch (name) {
      case 'open_codex_console': {
        const config = configStore.getConfig();
        let jobs = jobStore.listJobs(50);
        // 首包采用快速档案模式，跳过冷启动 .jsonl 扫盘，将首包耗时控制在毫秒级
        const codexProfile = readCodexProfile(undefined, { includeLocalUsage: false });
        const explicitConvId = String(args.conversation_id || '').trim();
        const explicitConvTitle = String(args.conversation_title || '').trim();
        const requestedId = String(args.jobId || '').trim();
        const requestedJob = jobs.find((job) => job.id === requestedId);
        const owner = String(requestedJob?.conversationId || '').trim();
        // 先检查归属，避免其他对话的任务参与目录、标题和选中项推断。
        if (requestedJob && explicitConvId && !owner) {
          jobStore.bindJobConversation(requestedId, explicitConvId, explicitConvTitle);
          jobs = jobStore.listJobs(50);
        }
        const activeConversationId = explicitConvId || owner;
        const scopedJobs = activeConversationId
          ? jobs.filter((job) => String(job.conversationId || '').trim() === activeConversationId)
          : jobs;
        const targetJob = scopedJobs.find((job) => job.id === requestedId);
        // 全局空参打开时不把历史任务当作当前项目，限定对话后才回退到该对话的最新任务。
        const selectedJob = targetJob || (activeConversationId ? scopedJobs[0] : null);
        const selectedJobId = selectedJob?.id || '';
        const activeProjectCwd = String(args.cwd || '').trim() || selectedJob?.cwd || '';
        const activeConversationTitle = explicitConvTitle || selectedJob?.conversationTitle || '';
        const scopedRunningCount = scopedJobs.filter((j) => j.status === 'running').length;
        const focusTab =
          args.focusTab ||
          (activeConversationId && scopedRunningCount > 0 ? 'monitor' : 'dispatch');
        // 首包始终对非选中任务做摘要瘦身；仅在直接定位监控详情或显式指定 jobId 时保留该条完整数据
        const detailJobId = focusTab === 'monitor' || Boolean(targetJob) ? selectedJobId : '';
        const lightJobs = scopedJobs.map((j) => (j.id === detailJobId ? j : summarizeJobForList(j)));
        const payload = {
          focusTab,
          selectedJobId,
          explicitJobSelection: Boolean(targetJob),
          activeProjectCwd,
          activeConversationId,
          activeConversationTitle,
          // 首包不再同步扫描技能目录（省去 ~170ms I/O），改由前端在首帧后按 activeProjectCwd 异步补拉
          skillsLoaded: false,
          config,
          storageInfo: getPublicStorageInfo(),
          runningJobsCount: jobStore.countRunningJobs(),
          jobs: lightJobs,
          ...(activeConversationId ? { paneScopeMeta: buildPaneScopeMeta(jobs, activeConversationId) } : {}),
          codexProfile,
        };
        return toolResult(
          `Codex 指挥台已就绪：当前默认模型 ${config.defaultModel || codexProfile.defaultModel || '未配置'}，登录账号 ${codexProfile.account.email || codexProfile.account.name || '未登录'}，运行中任务 ${scopedRunningCount} 个。`,
          payload,
        );
      }

      case 'codex_doctor': {
        const report = await runCodexDoctor();
        const summary = report.installed
          ? `检测到 ${report.version}（路径: ${report.binary}），健康状态: ${report.healthy ? '正常' : '需排查'}。\n\n${report.doctorOutput}`
          : `未检测到可用的 codex-cli（${report.binary}）：${report.doctorOutput}`;
        return toolResult(summary, report, !report.installed);
      }

      case 'codex_job_steer': {
        const result = await steerCodexJob(args.job_id, args.prompt, jobStore);
        return toolResult('已向当前轮次追加纠偏指令', result);
      }

      case 'codex_fork':
      case 'codex_exec': {
        const cfg = configStore.getConfig();
        const preset = configStore.getPreset(args.preset_id);
        // 先校验原始指令，避免规则前缀掩盖空输入。分叉的真实目录必须在检查写锁之前确定。
        if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw new Error('prompt 不能为空');
        const parent = name === 'codex_fork' ? resolveForkParent(args, jobStore) : null;
        // 继承和启动复用同一次来源校验，避免按未去空白的编号再次查找或选中同线程的其他任务。
        const parentJob = parent?.parentJob;
        const targetCwd = args.cwd || parent?.cwd || cfg.defaultCwd;
        const effectiveSchemaPreset =
          args.schema_preset !== undefined ? args.schema_preset : preset?.schemaPreset || '';
        // 提前校验输出契约参数，非法预设名直接返回可读错误
        resolveOutputSchema({
          outputSchema: args.output_schema,
          schemaPreset: effectiveSchemaPreset,
        });
        const skillRes = resolveSkillsPromptBlock(args.skills, targetCwd);
        const injectRules =
          args.inject_rules !== undefined ? Boolean(args.inject_rules) : cfg.autoInjectRules;
        const ruleRes = resolveRulesPromptBlock({
          cwd: targetCwd,
          explicitRules: args.rules,
          autoInject: injectRules,
          excludedRules: cfg.excludedRules,
          includeGlobalFallback: injectRules,
          nativeFallbackEnabled: injectRules,
        });
        const rawPrompt = String(args.prompt || '');
        const prefixedPrompt = preset?.promptPrefix ? `${preset.promptPrefix}${rawPrompt}` : rawPrompt;
        const finalPrompt = `${skillRes.promptBlock}${ruleRes.promptBlock}${prefixedPrompt}`;
        return await dispatchTask(
          {
            kind: parent ? 'fork' : 'exec',
            forkParent: parent,
            groupId: parentJob?.groupId || '',
            source: args.source || 'model',
            prompt: finalPrompt,
            cwd: targetCwd,
            conversationId: String(args.conversation_id || '').trim() || parentJob?.conversationId || '',
            conversationTitle: String(args.conversation_title || '').trim() || parentJob?.conversationTitle || '',
            projectName: String(args.project_name || '').trim() || parentJob?.projectName || '',
            presetId: preset?.id || '',
            model: args.model !== undefined ? args.model : preset?.model || cfg.defaultModel,
            reasoningEffort:
              args.reasoning_effort !== undefined
                ? args.reasoning_effort
                : preset?.reasoningEffort || cfg.defaultReasoningEffort,
            // 只有显式指定沙箱才能覆盖父任务的只读限制。
            sandbox: args.sandbox || parentJob?.sandbox || preset?.sandbox || cfg.defaultSandbox,
            worktree:
              args.worktree !== undefined
                ? Boolean(args.worktree)
                : preset
                  ? Boolean(preset.worktree)
                  : cfg.defaultWorktree,
            skills: skillRes.resolvedNames,
            missingSkills: skillRes.missingNames,
            rulesMeta: ruleRes.meta,
            enableGeminiFallback: injectRules,
            addDirs: Array.isArray(args.add_dirs) ? args.add_dirs : [],
            timeoutSec: args.timeout_sec || preset?.timeoutSec || cfg.defaultTimeoutSec,
            idleTimeoutSec:
              args.idle_timeout_sec !== undefined
                ? args.idle_timeout_sec
                : cfg.defaultIdleTimeoutSec,
            autoCancelOnStall:
              args.auto_cancel_on_stall !== undefined
                ? Boolean(args.auto_cancel_on_stall)
                : Boolean(cfg.autoCancelOnStall),
            outputSchema: args.output_schema || null,
            schemaPreset: effectiveSchemaPreset,
            skipGitRepoCheck:
              args.skip_git_repo_check !== undefined
                ? args.skip_git_repo_check === true
                : cfg.skipGitRepoCheck,
          },
          args,
          cfg,
        );
      }

      case 'codex_resume': {
        if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw new Error('prompt 不能为空');
        const cfg = configStore.getConfig();
        const targetCwd = args.cwd || cfg.defaultCwd;
        // 与执行器的 --last 分支一致，避免同时给出两个参数时从被忽略的线程继承元数据。
        const threadId = String(args.thread_id || '').trim();
        const useLast = Boolean(args.use_last) || !threadId;
        const prevJob = useLast
          ? jobStore.findLatestJobByCwd(targetCwd)
          : jobStore.findJobByThreadId(threadId);
        const conversationId =
          String(args.conversation_id || '').trim() || prevJob?.conversationId || '';
        const conversationTitle =
          String(args.conversation_title || '').trim() || prevJob?.conversationTitle || '';
        const projectName =
          String(args.project_name || '').trim() || prevJob?.projectName || '';
        // resume 默认不重复自动注入 always_on，仅当显式传入 rules 时按需追加
        const hasExplicitResumeRules = Array.isArray(args.rules) && args.rules.length > 0;
        const ruleRes = hasExplicitResumeRules
          ? resolveRulesPromptBlock({
              cwd: targetCwd,
              explicitRules: args.rules,
              autoInject: false,
              excludedRules: cfg.excludedRules,
              includeGlobalFallback: false,
              nativeFallbackEnabled: false,
            })
          : { promptBlock: '', meta: null };
        const finalResumePrompt = `${ruleRes.promptBlock}${String(args.prompt || '')}`;
        return await dispatchTask(
          {
            kind: 'resume',
            groupId: prevJob?.groupId,
            source: args.source || 'model',
            prompt: finalResumePrompt,
            cwd: targetCwd,
            conversationId,
            conversationTitle,
            projectName,
            threadId: useLast ? '' : threadId,
            useLast,
            skipGitRepoCheck: args.skip_git_repo_check === undefined ? cfg.skipGitRepoCheck : args.skip_git_repo_check === true,
            model: args.model !== undefined ? args.model : cfg.defaultModel,
            reasoningEffort:
              args.reasoning_effort !== undefined
                ? args.reasoning_effort
                : cfg.defaultReasoningEffort,
            sandbox: 'workspace-write',
            rulesMeta: ruleRes.meta,
            enableGeminiFallback: false,
            timeoutSec: args.timeout_sec || cfg.defaultTimeoutSec,
            idleTimeoutSec:
              args.idle_timeout_sec !== undefined
                ? args.idle_timeout_sec
                : cfg.defaultIdleTimeoutSec,
            autoCancelOnStall:
              args.auto_cancel_on_stall !== undefined
                ? Boolean(args.auto_cancel_on_stall)
                : Boolean(cfg.autoCancelOnStall),
          },
          args,
          cfg,
        );
      }

      case 'codex_review': {
        const cfg = configStore.getConfig();
        const preset = configStore.getPreset(args.preset_id);
        const targetCwd = args.cwd || cfg.defaultCwd;
        const effectiveSchemaPreset =
          args.schema_preset !== undefined ? args.schema_preset : preset?.schemaPreset || '';
        resolveOutputSchema({
          outputSchema: args.output_schema,
          schemaPreset: effectiveSchemaPreset,
        });
        const skillRes = resolveSkillsPromptBlock(args.skills, targetCwd);
        const injectRules =
          args.inject_rules !== undefined ? Boolean(args.inject_rules) : cfg.autoInjectRules;
        const ruleRes = resolveRulesPromptBlock({
          cwd: targetCwd,
          explicitRules: args.rules,
          autoInject: injectRules,
          excludedRules: cfg.excludedRules,
          includeGlobalFallback: injectRules,
          nativeFallbackEnabled: injectRules,
        });
        const userPrompt = String(args.prompt || '').trim();
        const presetPrefix = String(preset?.promptPrefix || '').trim();
        const baseReviewPrompt =
          presetPrefix && userPrompt
            ? `${presetPrefix}\n\n补充重点：\n${userPrompt}`
            : presetPrefix || userPrompt;
        const finalPrompt = `${skillRes.promptBlock}${ruleRes.promptBlock}${baseReviewPrompt}`.trim();
        return await dispatchTask(
          {
            kind: 'review',
            source: args.source || 'model',
            prompt: finalPrompt,
            cwd: targetCwd,
            conversationId: String(args.conversation_id || '').trim(),
            conversationTitle: String(args.conversation_title || '').trim(),
            projectName: String(args.project_name || '').trim(),
            presetId: preset?.id || '',
            model: args.model !== undefined ? args.model : preset?.model || cfg.defaultModel,
            reasoningEffort:
              args.reasoning_effort !== undefined
                ? args.reasoning_effort
                : preset?.reasoningEffort || cfg.defaultReasoningEffort,
            sandbox: 'read-only',
            skills: skillRes.resolvedNames,
            missingSkills: skillRes.missingNames,
            rulesMeta: ruleRes.meta,
            enableGeminiFallback: injectRules,
            reviewMode: args.mode || 'uncommitted',
            baseBranch: args.base_branch || '',
            commitSha: args.commit_sha || '',
            timeoutSec: args.timeout_sec || preset?.timeoutSec || cfg.defaultTimeoutSec,
            idleTimeoutSec:
              args.idle_timeout_sec !== undefined
                ? args.idle_timeout_sec
                : cfg.defaultIdleTimeoutSec,
            autoCancelOnStall:
              args.auto_cancel_on_stall !== undefined
                ? Boolean(args.auto_cancel_on_stall)
                : Boolean(cfg.autoCancelOnStall),
            outputSchema: args.output_schema || null,
            schemaPreset: effectiveSchemaPreset,
          },
          args,
          cfg,
        );
      }

      case 'codex_job_status': {
        const targets = resolveBatchTargets(args);
        if (targets) return await batchJobStatus(targets, args);
        if (args.job_id) {
          const job =
            Number(args.wait_sec) > 0
              ? await jobStore.waitForJob(args.job_id, Number(args.wait_sec))
              : jobStore.getJob(args.job_id);
          if (!job) {
            return toolResult(`未找到任务 ${args.job_id}`, { error: 'NOT_FOUND' }, true);
          }
          // 仅显式读取目标时消警，列表与指挥台自动刷新不得吞掉通知。
          const acknowledged = jobStore.ackJobNotifications(args.job_id);
          return toolResult(formatJobTextSummary(acknowledged), { job: acknowledged });
        }
        const jobs = jobStore.listJobs(50);
        const text =
          jobs.length === 0
            ? '当前没有任何 Codex 任务记录。'
            : jobs
                .map((j) => `- [${j.status}] ${j.id} (${j.kind}, ${j.elapsedSec}s) ${j.cwd}`)
                .join('\n');
        return toolResult(text, { jobs });
      }

      case 'codex_job_cancel': {
        // 直接调用 JSON-RPC 也必须校验选择器，避免误取消整个分组。
        const selectors = ['job_id', 'job_ids', 'group_id'].filter((key) => args[key] !== undefined);
        const targets = resolveBatchTargets(args);
        if (selectors.length !== 1 || (!targets && !String(args.job_id || '').trim())) {
          return toolResult('请提供 job_id、job_ids 或 group_id 中的一项有效参数。', { error: 'INVALID_ARGUMENT' }, true);
        }
        if (targets) {
          const batch = await jobStore.cancelJobs(targets.jobIds);
          const text = [`共 ${batch.total} 项，已取消 ${batch.cancelledCount} 项，跳过 ${batch.skippedCount} 项。`,
            ...batch.results.map((item) => `- ${item.jobId} ${item.message}`)].join('\n');
          return toolResult(text, { groupId: targets.groupId, ...batch });
        }
        const res = await jobStore.cancelJob(args.job_id);
        return toolResult(res.message, res, !res.cancelled && !res.job);
      }

      case 'codex_job_rollback': {
        const job = jobStore.getJob(args.job_id);
        if (!job) {
          return toolResult(`未找到任务 ${args.job_id}`, { error: 'NOT_FOUND', rolledBack: false }, true);
        }
        const res = await rollbackCodexJob(job, { force: Boolean(args.force) });
        let updatedJob = job;
        if (res.rolledBack) {
          updatedJob = jobStore.markJobRolledBack(job.id, res.message) || job;
        }
        return toolResult(res.message, { ...res, job: updatedJob }, !res.rolledBack && res.conflicts.length === 0);
      }

      case 'app_get_dashboard_state': {
        const config = configStore.getConfig();
        const includeJobs = args.include_jobs !== false;
        const includeSkills = args.include_skills !== false;
        const includeProfile = args.include_profile !== false;
        const profileMode = args.profile_mode === 'fast' ? 'fast' : 'full';

        const convId = String(args.conversation_id || '').trim();
        const boundIds = new Set(
          Array.isArray(args.bound_job_ids)
            ? args.bound_job_ids.map((id) => String(id || '').trim()).filter(Boolean)
            : [],
        );
        const isScopedPane = Boolean(convId) || boundIds.size > 0;

        let jobs;
        let paneScopeMeta;
        let scopedSkillFallbackCwd = '';
        if (includeJobs || (includeSkills && !String(args.cwd || '').trim() && isScopedPane)) {
          const allJobs = jobStore.listJobs(50);
          let scoped = allJobs;
          if (isScopedPane) {
            scoped = scoped.filter((j) => {
              const jobConv = String(j.conversationId || '').trim();
              const matchConv = Boolean(convId) && jobConv === convId;
              // bound_job_ids 仅允许放行未归属任务或同对话任务，严禁穿透返回已归属其他对话的任务
              const matchBound = boundIds.has(j.id) && (!jobConv || (Boolean(convId) && jobConv === convId));
              return matchConv || matchBound;
            });
            if (includeJobs) {
              paneScopeMeta = buildPaneScopeMeta(allJobs, convId);
            }
          }
          scopedSkillFallbackCwd = scoped[0]?.cwd || '';

          if (includeJobs) {
            if (args.summary_only === true && scoped.length > 0) {
              const includeSelectedDetail = args.include_selected_detail !== false;
              const requestedId = String(args.selected_job_id || '').trim();
              const detailId = !includeSelectedDetail
                ? ''
                : requestedId && scoped.some((j) => j.id === requestedId)
                  ? requestedId
                  : requestedId
                    ? ''
                    : scoped[0].id;
              jobs = scoped.map((j) => (j.id === detailId ? j : summarizeJobForList(j)));
            } else {
              jobs = scoped;
            }
          }
        }

        const skillScanCwd =
          String(args.cwd || '').trim() ||
          (isScopedPane ? scopedSkillFallbackCwd : '') ||
          config.defaultCwd ||
          '';

        const state = {
          config,
          storageInfo: getPublicStorageInfo(),
          runningJobsCount: jobStore.countRunningJobs(),
          ...(includeJobs ? { jobs } : {}),
          ...(paneScopeMeta ? { paneScopeMeta } : {}),
          activeProjectCwd: '',
          ...(includeSkills ? { availableSkills: getDashboardSkills(skillScanCwd) } : {}),
          ...(includeProfile
            ? { codexProfile: readCodexProfile(undefined, { includeLocalUsage: profileMode !== 'fast' }) }
            : {}),
          serverTime: new Date().toISOString(),
        };
        return toolResult('ok', state);
      }

      case 'app_bind_job_conversation': {
        const jobId = String(args.job_id || '').trim();
        const convId = String(args.conversation_id || '').trim();
        const convTitle = String(args.conversation_title || '').trim();
        if (!jobId || !convId) {
          return toolResult('job_id 与 conversation_id 均不能为空', { error: 'INVALID_ARGUMENT', bound: false }, true);
        }
        const existing = jobStore.getJob(jobId);
        if (!existing) {
          return toolResult(`未找到任务 ${jobId}`, { error: 'NOT_FOUND', bound: false }, true);
        }
        const existingConv = String(existing.conversationId || '').trim();
        // 严格禁止劫持已归属其他对话的任务，保证侧栏隔离不可被绕过
        if (existingConv && existingConv !== convId) {
          return toolResult('CONVERSATION_ALREADY_BOUND', { error: 'CONVERSATION_ALREADY_BOUND' }, true);
        }
        // 重复认领只确认结果，不泄露提示词、路径或执行记录。
        if (existingConv === convId) {
          return toolResult('任务已绑定到当前会话', { bound: true, jobId });
        }
        const updated = jobStore.bindJobConversation(jobId, convId, convTitle);
        return toolResult(`已将任务 ${jobId} 绑定到当前会话`, { bound: true, job: updated });
      }

      case 'app_save_config': {
        const saved = configStore.saveConfig(args.config);
        return toolResult('配置已保存', { config: saved });
      }

      case 'app_set_data_dir': {
        const runningCount = jobStore.countRunningJobs();
        if (startingWrites.size > 0 || jobStore.hasRunningJobs()) {
          const msg = `当前存在 ${Math.max(1, runningCount)} 个运行中的任务，请等待任务结束或先取消任务后再切换插件数据目录。`;
          return toolResult(
            msg,
            {
              error: 'ACTIVE_JOBS_RUNNING',
              runningCount: Math.max(1, runningCount),
              storageInfo: getPublicStorageInfo(),
            },
            true,
          );
        }

        const switchRes = switchStorageDataDir({
          currentState: storageState,
          targetDir: args.target_dir,
          reset: args.reset === true,
          mode: args.mode || 'migrate',
          overwrite: args.overwrite === true,
        });
        if (!switchRes.ok) {
          return toolResult(
            switchRes.message,
            {
              error: switchRes.code,
              targetDir: switchRes.targetDir || '',
              existingFiles: switchRes.existingFiles || [],
              storageInfo: getPublicStorageInfo(),
            },
            true,
          );
        }

        if (switchRes.changed) {
          storageState = switchRes.storageInfo;
          configStore.reloadFromDir(storageState.activeDataDir);
          jobStore.reloadFromDir(storageState.activeDataDir);
          dashboardSkillsCache.clear();
        }

        return toolResult(switchRes.message, {
          changed: switchRes.changed,
          migratedFiles: switchRes.migratedFiles,
          previousDataDir: switchRes.previousDataDir,
          storageInfo: getPublicStorageInfo(),
          config: configStore.getConfig(),
        });
      }

      case 'app_delete_job': {
        const convId = String(args.conversation_id || '').trim();
        const hasIds = Object.hasOwn(args, 'job_ids');
        const unboundOnly = args.unbound_only === true;
        // 类型错误或条件矛盾时必须在访问仓库前拒绝，避免错误参数退化为全量删除。
        if ((Object.hasOwn(args, 'unbound_only') && typeof args.unbound_only !== 'boolean') ||
            (hasIds && (!Array.isArray(args.job_ids) || args.job_ids.some((id) => typeof id !== 'string'))) ||
            (unboundOnly && convId)) {
          return toolResult('清理条件无效', { error: 'INVALID_ARGUMENT', deletedCount: 0 }, true);
        }
        const boundIds = new Set((args.job_ids || []).map((id) => id.trim()).filter(Boolean));
        if (hasIds && !boundIds.size) return toolResult('已清理 0 条历史任务', { deletedCount: 0 });
        const res = jobStore.deleteJob(args.job_id, {
          cwd: args.cwd || '',
          cwds: Array.isArray(args.cwds) ? args.cwds : [],
          projectName: args.project_name || '',
          conversationId: convId,
          jobIds: hasIds ? Array.from(boundIds) : undefined,
          unboundOnly,
        });
        // 未归属清理只报告计数，不把其他对话的任务列表带回侧栏。
        if (unboundOnly) return toolResult(`已清理 ${res.deletedCount} 条历史任务`, res);
        let remainingJobs = jobStore.listJobs(50);
        if (convId || boundIds.size > 0) {
          remainingJobs = remainingJobs.filter((j) => {
            const jobConv = String(j.conversationId || '').trim();
            return (
              (Boolean(convId) && jobConv === convId) ||
              (boundIds.has(j.id) && (!jobConv || (Boolean(convId) && jobConv === convId)))
            );
          });
        }
        return toolResult(`已清理 ${res.deletedCount} 条历史任务`, {
          ...res,
          jobs: remainingJobs,
        });
      }

      case 'app_refresh_usage': {
        const liveUsage = await fetchLiveCodexRateLimits();
        const codexProfile = readCodexProfile();
        return toolResult(
          `${liveUsage.source === "local" ? "已读取本地用量" : "已从云端刷新实时用量"}：5 小时已用 ${liveUsage.primary?.usedPercent ?? '-'}%，7 天周已用 ${liveUsage.secondary?.usedPercent ?? '-'}%。`,
          { codexProfile },
        );
      }

      default:
        return toolResult(`未知工具: ${name}`, { error: 'UNKNOWN_TOOL' }, true);
    }
  } catch (err) {
    return toolResult(`调用失败: ${err.message}`, { error: err.message }, true);
  }
}

/**
 * 向 stdout 发送一条 JSON-RPC 2.0 响应消息
 * @param {object} payload 响应体
 */
function sendJsonRpc(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

/**
 * 处理单条 MCP JSON-RPC 请求
 * @param {object} msg 解析后的请求对象
 */
async function handleJsonRpcMessage(msg) {
  const { id, method, params } = msg;

  // 通知类消息无需回复
  if (id === undefined || id === null) {
    return;
  }

  try {
    switch (method) {
      case 'initialize': {
        const protocolVersion = params?.protocolVersion || '2025-03-26';
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: {
              name: 'codex-bridge',
              version: '0.3.0',
            },
          },
        });
        return;
      }

      case 'ping': {
        sendJsonRpc({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      case 'tools/list': {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: { tools: TOOLS },
        });
        return;
      }

      case 'tools/call': {
        const result = await handleToolCall(params?.name, params?.arguments || {});
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result,
        });
        return;
      }

      case 'resources/list': {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            resources: [
              {
                uri: UI_RESOURCE_URI,
                name: 'Codex 指挥台',
                description: 'Codex Bridge 可视化配置与任务指挥台界面',
                mimeType: UI_RESOURCE_MIME,
                _meta: {
                  ui: {
                    prefersBorder: false,
                  },
                },
              },
            ],
          },
        });
        return;
      }

      case 'resources/read': {
        if (params?.uri !== UI_RESOURCE_URI) {
          sendJsonRpc({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `未知资源 URI: ${params?.uri}` },
          });
          return;
        }
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: UI_RESOURCE_URI,
                mimeType: UI_RESOURCE_MIME,
                text: loadUiHtml(),
                _meta: {
                  ui: {
                    prefersBorder: false,
                  },
                },
              },
            ],
          },
        });
        return;
      }

      default: {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `不支持的方法: ${method}` },
        });
      }
    }
  } catch (err) {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err.message || '服务器内部错误' },
    });
  }
}

/**
 * 启动 stdio JSON-RPC 监听循环
 */
function startServer() {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  // 宿主关闭输入时优先让 Codex 正常退出，进程同步退出时兜底回收遗留子进程。
  rl.once('close', () => shutdownAppServer());
  process.once('exit', () => shutdownAppServer(true));
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      shutdownAppServer();
      process.stdin.destroy();
    });
  }
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      void handleJsonRpcMessage(msg);
    } catch (err) {
      process.stderr.write(`[codex-bridge] JSON 解析失败: ${err.message}\n`);
    }
  });
}

startServer();
