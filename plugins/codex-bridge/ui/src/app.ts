import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import {
  canSteerJob, computeDashboardSignature, createDraftStore, esc, findParentJob,
  followupThreadId, formatRelativeFileLabel, renderCappedTextBlock, renderStructuredResultSection,
} from './monitor';

type ReasoningEffort = '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

/** 可选推理强度（思考强度）档位与展示文案，覆盖本机 Codex 模型支持范围 */
const REASONING_EFFORT_OPTIONS: Array<{ value: Exclude<ReasoningEffort, ''>; label: string }> = [
  { value: 'low', label: 'low（快速）' },
  { value: 'medium', label: 'medium（均衡）' },
  { value: 'high', label: 'high（深度）' },
  { value: 'xhigh', label: 'xhigh（超高）' },
  { value: 'max', label: 'max（极限）' },
  { value: 'ultra', label: 'ultra（超强含自动拆解）' },
];

/**
 * 归一化推理强度值，空值或非法值统一归为空字符串（表示继承本机默认）
 * @param value 原始值
 * @returns 合法推理强度枚举或空字符串
 */
function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (REASONING_EFFORT_OPTIONS.some((item) => item.value === normalized)) {
    return normalized as Exclude<ReasoningEffort, ''>;
  }
  return '';
}

/**
 * 渲染推理强度下拉框选项 HTML，供指挥发单与配置页共用
 * @param selected 当前选中值
 * @param inheritLabel 留空继承项的显示文案
 * @returns option 标签 HTML 字符串
 */
function renderReasoningEffortOptions(selected: ReasoningEffort, inheritLabel: string): string {
  const inheritOption = `<option value="" ${selected === '' ? 'selected' : ''}>${esc(inheritLabel)}</option>`;
  const effortOptions = REASONING_EFFORT_OPTIONS.map(
    (opt) =>
      `<option value="${esc(opt.value)}" ${selected === opt.value ? 'selected' : ''}>${esc(opt.label)}</option>`,
  ).join('');
  return `${inheritOption}${effortOptions}`;
}

interface Preset {
  id: string;
  name: string;
  description: string;
  mode: 'exec' | 'review';
  sandbox: 'read-only' | 'workspace-write';
  worktree: boolean;
  model: string;
  reasoningEffort?: ReasoningEffort;
  timeoutSec: number;
  promptPrefix: string;
  schemaPreset?: string;
}

export interface PluginConfig {
  enableHooks: boolean;
  slimRuntime: boolean;
  ephemeral: boolean;
  defaultSyncWaitSec: number;
  defaultModel: string;
  defaultReasoningEffort?: ReasoningEffort;
  defaultSandbox: 'read-only' | 'workspace-write';
  defaultWorktree: boolean;
  defaultTimeoutSec: number;
  defaultIdleTimeoutSec?: number;
  autoCancelOnStall?: boolean;
  defaultCwd: string;
  skipGitRepoCheck: boolean;
  autoInjectRules?: boolean;
  excludedRules?: string[];
  presets: Preset[];
}

interface RulesMeta {
  inlineRules?: string[];
  pathRules?: string[];
  excludedRules?: string[];
  missingRules?: string[];
  globalFallbackUsed?: boolean;
  nativeFallbackEnabled?: boolean;
  totalInlineBytes?: number;
}

interface JobEvent {
  ts: string;
  type: string;
  title: string;
  detail: string;
}

export interface JobItem {
  groupId?: string;
  phase?: string;
  engine?: 'app-server' | 'exec';
  engineFallback?: boolean;
  turnId?: string;
  parentThreadId?: string;
  parentJobId?: string;
  canSteer?: boolean;
  slimRuntime?: boolean;
  slimFallback?: boolean;
  ephemeral?: boolean;
  handoffToBackground?: boolean;
  id: string;
  kind: 'exec' | 'resume' | 'review' | 'fork';
  source: 'model' | 'manual';
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  prompt: string;
  cwd: string;
  conversationId?: string;
  conversationTitle?: string;
  projectName?: string;
  presetId: string;
  model: string;
  sandbox: string;
  worktree: boolean;
  skills?: string[];
  rulesMeta?: RulesMeta | null;
  checkpoint?: {
    isGitRepo?: boolean;
    headSha?: string;
    stashSha?: string;
  } | null;
  rolledBack?: boolean;
  rolledBackAt?: string;
  threadId: string;
  elapsedSec: number;
  idleSec?: number;
  idleTimeoutSec?: number;
  lastEventAt?: string;
  updatedAt?: string;
  stalled?: boolean;
  stallCount?: number;
  isSummary?: boolean;
  schemaPreset?: string;
  structuredResult?: unknown;
  schemaError?: string;
  noChangesWarning?: boolean;
  lastMessage: string;
  error: string;
  changedFiles: string[];
  gitDiffStat?: string;
  commandsRun: string[];
  events: JobEvent[];
}

interface UnboundJobSummary {
  id: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  kind: 'exec' | 'resume' | 'review' | 'fork';
  engine?: 'app-server' | 'exec';
  phase?: string;
  groupId?: string;
  cwd: string;
  elapsedSec: number;
  updatedAt?: string;
  promptPreview: string;
}

interface ConversationSummary {
  conversationId: string;
  conversationTitle: string;
  runningCount: number;
  totalCount: number;
  latestUpdatedAt?: string;
}

export interface PaneScopeMeta {
  otherRunningCount: number;
  unboundTotalCount?: number;
  unboundFinishedCount?: number;
  unboundJobs: UnboundJobSummary[];
  conversations: ConversationSummary[];
}

interface SkillSummary {
  name: string;
  description: string;
  scope: string;
}

interface ProjectOption {
  key: string;
  path: string;
  name: string;
  subNames: string[];
  cwds: string[];
  projectName?: string;
  count: number;
}

interface DoctorReport {
  installed: boolean;
  binary: string;
  version: string;
  healthy: boolean;
  doctorOutput: string;
}

interface RateWindow {
  usedPercent: number;
  windowMinutes: number;
  resetsAt: string;
  isExpired: boolean;
}

export interface StorageInfo {
  activeDataDir: string;
  defaultDataDir: string;
  configuredCustomDir: string;
  isCustom: boolean;
  locked: boolean;
  lockSource: '' | 'cli' | 'env';
  lockReason: string;
  fallbackWarning: string;
}

export interface CodexProfile {
  defaultModel: string;
  reasoningEffort: string;
  serviceTier: string;
  availableModels: string[];
  account: {
    loggedIn: boolean;
    authMode: string;
    email: string;
    name: string;
    planType: string;
    subscriptionUntil: string;
  };
  usage: {
    source?: 'live' | 'local';
    updatedAt: string;
    limitId: string;
    planType: string;
    primary: RateWindow | null;
    secondary: RateWindow | null;
    resetCreditsCount?: number;
  } | null;
  usagePending?: boolean;
}

type TabKey = 'dispatch' | 'monitor' | 'settings';
type ScopeMode = 'conversation' | 'project' | 'all';

const timelineModes = { concise: '简洁', default: '默认', detailed: '详细' } as const;
type TimelineVerbosity = keyof typeof timelineModes;

/** 按当前配置和项目路径创建全新的发单表单，技能数组和预设随会话独立保存。 */
function createDispatchForm(config?: PluginConfig | null, cwd = '') {
  return {
    selectedPresetId: 'daily-coding',
    cwd: cwd || config?.defaultCwd || '',
    prompt: '',
    model: config?.defaultModel || '',
    reasoningEffort: normalizeReasoningEffort(config?.defaultReasoningEffort),
    sandbox: config?.defaultSandbox ?? 'workspace-write',
    worktree: config?.defaultWorktree ?? false,
    mode: 'exec' as 'exec' | 'review',
    reviewMode: 'uncommitted' as 'uncommitted' | 'base' | 'commit',
    baseBranch: '',
    commitSha: '',
    timeoutSec: config?.defaultTimeoutSec ?? 300,
    skipGitRepoCheck: config?.skipGitRepoCheck ?? false,
    skills: [] as string[],
    skillInput: '',
  };
}

const state = {
  // 轮询只替换任务数据，保留当前会话的档位和逐条展开记录。
  timelineVerbosity: 'default' as TimelineVerbosity,
  expandedTimelineKeys: new Set<string>(),
  expandedTextBlocks: new Set<string>(),
  activeTab: 'dispatch' as TabKey,
  config: null as PluginConfig | null,
  storageInfo: null as StorageInfo | null,
  runningJobsCount: 0,
  storageTargetInput: '',
  storageTargetInitialized: false,
  storageMigrationMode: 'migrate' as 'migrate' | 'switch',
  storageSwitching: false,
  storageConflict: null as { targetDir: string; existingFiles: string[]; reset: boolean } | null,
  appConnected: false,
  codexProfile: null as CodexProfile | null,
  availableSkills: [] as SkillSummary[],
  jobs: [] as JobItem[],
  activeProjectCwd: '',
  activeConversationId: '',
  activeConversationTitle: '',
  boundJobIds: [] as string[],
  scopeMode: 'all' as ScopeMode,
  selectedProjectKey: 'ALL',
  selectedJobId: '',
  scopeVersion: 0,
  // 表单按需取得，保证创建时已应用本会话的项目路径和配置。
  get dispatchForm(): ReturnType<typeof createDispatchForm> {
    return drafts.dispatch(this.activeConversationId);
  },
  settingsForm: {
    enableHooks: true,
    slimRuntime: true,
    ephemeral: false,
    defaultSyncWaitSec: 90,
    defaultModel: '',
    defaultReasoningEffort: '' as ReasoningEffort,
    defaultSandbox: 'workspace-write' as 'read-only' | 'workspace-write',
    defaultWorktree: false,
    defaultTimeoutSec: 300,
    defaultIdleTimeoutSec: 90,
    autoCancelOnStall: false,
    defaultCwd: '',
    skipGitRepoCheck: false,
    autoInjectRules: true,
    excludedRulesText: '',
  },
  settingsDirty: false,
  knownConversationJobIds: new Set<string>(),
  hasInitializedJobSet: false,
  userLockedSelection: false,
  paneScopeMeta: null as PaneScopeMeta | null,
  paneJobListExpanded: false,
  paneScopeDrawerOpen: false,
  structuredRawModes: new Set<string>(),
  pendingMonitorRefresh: false,
  steeringJobId: '',
  claimingJobId: '',
  deletingUnboundJobId: '',
  clearingUnbound: false,
  confirmRollbackJobId: '',
  rollbackConflicts: [] as string[],
  rollingBackJobId: '',
  doctor: null as DoctorReport | null,
  doctorLoading: false,
  usageRefreshing: false,
  submitting: false,
  savingConfig: false,
  pollingVersion: -1,
  pendingForceRefresh: false,
  canSendMessage: false,
  lastDashboardSignature: '',
  lastRenderedTab: '' as TabKey | '',
  lastRenderedJobId: '',
  lastTimelineHtml: '',
  lastDynamicBodyHtml: '',
  lastMetaDrawerHtml: '',
  lastPaneSwitcherHtml: '',
  lastProjectOptions: '',
  lastStatusStripHtml: '',
  lastJobListHtml: '',
  skillsLoaded: false,
  skillsLoading: false,
  skillsLoadedCwd: '',
  profileFullLoading: false,
  lastProfileFetchAt: 0,
  pollTimer: 0 as number | undefined,
  promptDetailsOpen: false,
  statusStripExpanded: false,
  paneAdvancedOpen: false,
  toast: '',
  toastTimer: 0 as number | undefined,
};

const drafts = createDraftStore(() => createDispatchForm(state.config, state.activeProjectCwd));

/** 取回任务所属会话的输入草稿，全局视图也按任务自身的会话编号隔离。 */
function jobDraft(job: JobItem) {
  return drafts.job(state.activeConversationId || job.conversationId || '', job.id);
}

/** 根据首包配置初始化当前会话的默认值，切回旧对话时保留已经编辑的字段。 */
function syncDispatchDefaults(config: PluginConfig, firstLoad: boolean): void {
  if (!firstLoad) return;
  const form = state.dispatchForm;
  const defaults = createDispatchForm(config, state.activeProjectCwd);
  // 初次连接期间也允许提前输入指令和路径，配置包只负责提供其他选项的默认值。
  Object.assign(form, {
    cwd: form.cwd || defaults.cwd, model: form.model || defaults.model,
    reasoningEffort: form.reasoningEffort || defaults.reasoningEffort, sandbox: defaults.sandbox,
    worktree: defaults.worktree, timeoutSec: defaults.timeoutSec, skipGitRepoCheck: defaults.skipGitRepoCheck,
  });
}

/**
 * 渲染统一风格的极简内联 SVG 图标（1.75px 描边、零外链请求，遵循 MCP App CSP 与无障碍规范）
 * @param name 图标名称
 * @param extraClass 附加样式类（如 ico-spin / ico-sm）
 * @returns SVG HTML 字符串
 */
function renderIcon(
  name:
    | 'terminal'
    | 'send'
    | 'activity'
    | 'sliders'
    | 'refresh'
    | 'user'
    | 'cpu'
    | 'clock'
    | 'calendar'
    | 'stethoscope'
    | 'chevronDown'
    | 'chevronUp'
    | 'shield'
    | 'folder'
    | 'gitBranch'
    | 'layers'
    | 'link'
    | 'alertTriangle'
    | 'checkCircle'
    | 'trash',
  extraClass = '',
): string {
  const cls = `ico ${extraClass}`.trim();
  const paths: Record<typeof name, string> = {
    terminal: '<polyline points="4 17 10 11 4 5"></polyline><line x1="12" y1="19" x2="20" y2="19"></line>',
    send: '<line x1="22" y1="2" x2="11" y2="13"></line><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon>',
    activity: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"></polyline>',
    sliders: '<line x1="4" y1="21" x2="4" y2="14"></line><line x1="4" y1="10" x2="4" y2="3"></line><line x1="12" y1="21" x2="12" y2="12"></line><line x1="12" y1="8" x2="12" y2="3"></line><line x1="20" y1="21" x2="20" y2="16"></line><line x1="20" y1="12" x2="20" y2="3"></line><line x1="1" y1="14" x2="7" y2="14"></line><line x1="9" y1="8" x2="15" y2="8"></line><line x1="17" y1="16" x2="23" y2="16"></line>',
    refresh: '<polyline points="23 4 23 10 17 10"></polyline><polyline points="1 20 1 14 7 14"></polyline><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>',
    user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle>',
    cpu: '<rect x="4" y="4" width="16" height="16" rx="2"></rect><rect x="9" y="9" width="6" height="6"></rect><line x1="9" y1="1" x2="9" y2="4"></line><line x1="15" y1="1" x2="15" y2="4"></line><line x1="9" y1="20" x2="9" y2="23"></line><line x1="15" y1="20" x2="15" y2="23"></line><line x1="20" y1="9" x2="23" y2="9"></line><line x1="20" y1="14" x2="23" y2="14"></line><line x1="1" y1="9" x2="4" y2="9"></line><line x1="1" y1="14" x2="4" y2="14"></line>',
    clock: '<circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline>',
    calendar: '<rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line>',
    stethoscope: '<path d="M4.8 2.3A.3.3 0 1 0 5 2H4a2 2 0 0 0-2 2v5a6 6 0 0 0 6 6v0a6 6 0 0 0 6-6V4a2 2 0 0 0-2-2h-1a.2.2 0 1 0 .3.3"></path><path d="M8 15v1a6 6 0 0 0 6 6v0a6 6 0 0 0 6-6v-4"></path><circle cx="20" cy="10" r="2"></circle>',
    chevronDown: '<polyline points="6 9 12 15 18 9"></polyline>',
    chevronUp: '<polyline points="18 15 12 9 6 15"></polyline>',
    shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>',
    folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>',
    gitBranch: '<line x1="6" y1="3" x2="6" y2="15"></line><circle cx="18" cy="6" r="3"></circle><circle cx="6" cy="18" r="3"></circle><path d="M18 9a9 9 0 0 1-9 9"></path>',
    layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"></polygon><polyline points="2 17 12 22 22 17"></polyline><polyline points="2 12 12 17 22 12"></polyline>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path>',
    alertTriangle: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line>',
    checkCircle: '<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline>',
    trash: '<polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path>',
  };
  return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name]}</svg>`;
}

const app = new App({ name: 'Codex Bridge Console', version: '0.1.0' }, {});

/**
 * 局部更新独立 Toast 节点，避免轻提示显隐触发整页 DOM 销毁重建
 */
function syncToastDom(): void {
  let host = document.getElementById('toast-host');
  if (!state.toast) {
    if (host) host.remove();
    return;
  }
  if (!host) {
    host = document.createElement('div');
    host.id = 'toast-host';
    host.className = 'toast';
    host.setAttribute('role', 'status');
    document.body.appendChild(host);
  }
  host.textContent = state.toast;
}

/**
 * 显示底部轻提示消息
 * @param message 提示文案
 */
function showToast(message: string): void {
  state.toast = message;
  if (state.toastTimer) window.clearTimeout(state.toastTimer);
  syncToastDom();
  state.toastTimer = window.setTimeout(() => {
    state.toast = '';
    syncToastDom();
  }, 2600);
}

/**
 * 将本地绝对或相对路径转为 Antigravity 可打开的 file:// URI
 * @param filePath 文件路径
 * @param cwd 当前任务工作目录
 * @returns file:// URI 字符串
 */
function toFileUri(filePath: string, cwd: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const isAbs = /^[a-zA-Z]:\//.test(normalized) || normalized.startsWith('/');
  let fullPath = normalized;
  if (!isAbs && cwd) {
    const base = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
    fullPath = `${base}/${normalized.replace(/^\/+/, '')}`;
  }
  const encoded = fullPath
    .split('/')
    .map((seg, idx) => (idx === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  return encoded.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

/**
 * 格式化时间线短时间（HH:MM:SS）
 * @param iso ISO 时间戳
 * @returns 时分秒字符串
 */
function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toTimeString().slice(0, 8);
}

/**
 * 应用某套任务预设到当前发单表单
 * @param presetId 预设 ID
 */
function applyPreset(presetId: string): void {
  const preset = state.config?.presets.find((p) => p.id === presetId);
  if (!preset) return;
  state.dispatchForm.selectedPresetId = preset.id;
  state.dispatchForm.mode = preset.mode;
  state.dispatchForm.sandbox = preset.sandbox;
  state.dispatchForm.worktree = preset.worktree;
  state.dispatchForm.model = preset.model || state.config?.defaultModel || '';
  state.dispatchForm.reasoningEffort = normalizeReasoningEffort(
    preset.reasoningEffort || state.config?.defaultReasoningEffort || '',
  );
  state.dispatchForm.timeoutSec = preset.timeoutSec || state.config?.defaultTimeoutSec || 300;
  render();
}

/**
 * 将已保存的配置同步到配置表单状态（避免覆盖用户正在编辑的未保存内容）
 * @param cfg 服务端配置对象
 * @param force 是否强制覆盖（如刚保存成功或首次加载）
 */
function syncSettingsForm(cfg: PluginConfig, force = false): void {
  if (!force && state.settingsDirty) return;
  state.settingsForm = {
    // 旧配置缺少这些字段时沿用服务端默认值，保留显式设置的零秒等待。
    enableHooks: cfg.enableHooks ?? true,
    slimRuntime: cfg.slimRuntime ?? true,
    ephemeral: cfg.ephemeral ?? false,
    defaultSyncWaitSec: cfg.defaultSyncWaitSec ?? 90,
    defaultModel: cfg.defaultModel || '',
    defaultReasoningEffort: normalizeReasoningEffort(cfg.defaultReasoningEffort),
    defaultSandbox: cfg.defaultSandbox === 'read-only' ? 'read-only' : 'workspace-write',
    defaultWorktree: Boolean(cfg.defaultWorktree),
    defaultTimeoutSec: cfg.defaultTimeoutSec || 300,
    defaultIdleTimeoutSec:
      typeof cfg.defaultIdleTimeoutSec === 'number' ? cfg.defaultIdleTimeoutSec : 90,
    autoCancelOnStall: Boolean(cfg.autoCancelOnStall),
    defaultCwd: cfg.defaultCwd || '',
    skipGitRepoCheck: Boolean(cfg.skipGitRepoCheck),
    autoInjectRules: cfg.autoInjectRules !== false,
    excludedRulesText: Array.isArray(cfg.excludedRules) ? cfg.excludedRules.join(', ') : '',
  };
  state.settingsDirty = false;
}

/**
 * 归一化项目路径用于前端跨平台分组比对（兼容 Windows 大小写与斜杠差异）
 * @param cwd 原始项目路径
 * @returns 归一化键值
 */
function normalizeProjectKey(cwd: string): string {
  const raw = String(cwd || '').trim();
  if (!raw) return '';
  const unified = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[a-zA-Z]:/.test(unified) ? unified.toLowerCase() : unified;
}

/**
 * 提取项目目录末级文件夹名称用于精简展示
 * @param cwd 项目绝对路径
 * @returns 文件夹短名
 */
function getProjectDisplayName(cwd: string): string {
  const unified = String(cwd || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!unified) return '未指定目录';
  const parts = unified.split('/');
  return parts[parts.length - 1] || unified;
}

/** 不参与多仓库自动归并的常见泛用父目录名称集合 */
const GENERIC_PARENT_DIR_NAMES = new Set([
  'project',
  'projects',
  'workspace',
  'workspaces',
  'idea',
  'code',
  'codes',
  'repo',
  'repos',
  'src',
  'work',
  'works',
  'dev',
  'develop',
  'git',
  'github',
  'gitlab',
  'users',
  'desktop',
  'documents',
  'downloads',
  'home',
  'aaa_wrok',
  'aaa_work',
]);

/**
 * 判断当前是否处于对话右侧边栏（含消息能力）而非左侧全屏全局视图
 * @returns 是否为对话右侧边栏
 */
function isConversationPane(): boolean {
  return state.canSendMessage;
}

/**
 * 将经由本面板显式打开且原无 conversationId 的任务纳入本面板绑定列表
 * @param jobId 任务 ID
 */
function addBoundJobId(jobId: string): void {
  const cleaned = String(jobId || '').trim();
  if (!cleaned) return;
  if (!state.boundJobIds.includes(cleaned)) {
    state.boundJobIds = [...state.boundJobIds, cleaned];
  }
}

/**
 * 提取目录路径的上一级父目录（盘符根或单层路径返回空字符串）
 * @param cwd 原始目录绝对路径
 * @returns 父目录路径
 */
function getParentDirPath(cwd: string): string {
  const unified = String(cwd || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = unified.lastIndexOf('/');
  if (idx <= 0) return '';
  const parent = unified.slice(0, idx);
  // 排除仅剩盘符根目录（如 "D:"）的情况
  if (/^[a-zA-Z]:$/.test(parent)) return '';
  return parent;
}

/**
 * 判断父目录是否为常见泛用容器目录（避免把不相关项目误合并）
 * @param parentPath 父目录路径
 * @returns 是否为泛用父目录
 */
function isGenericParentDir(parentPath: string): boolean {
  if (!parentPath) return true;
  const leaf = getProjectDisplayName(parentPath).toLowerCase();
  if (!leaf || GENERIC_PARENT_DIR_NAMES.has(leaf)) return true;
  // 排除直接位于盘符根下的一级用户目录（如 C:/Users/xxx）
  const parts = parentPath.split('/').filter(Boolean);
  if (parts.length <= 2) return true;
  return false;
}

/**
 * 扫描任务列表，找出包含 2 个及以上不同子目录的非泛用公共父目录键集合（用于多文件夹项目自动归并）
 * @param jobs 任务列表
 * @returns 可自动归并的父目录归一化键集合
 */
function getSharedParentKeys(jobs: JobItem[]): Set<string> {
  const parentChildrenMap = new Map<string, Set<string>>();
  for (const job of jobs) {
    if (job.projectName && job.projectName.trim()) continue;
    const cwdKey = normalizeProjectKey(job.cwd);
    if (!cwdKey) continue;
    const parentPath = getParentDirPath(job.cwd);
    if (!parentPath || isGenericParentDir(parentPath)) continue;
    const parentKey = normalizeProjectKey(parentPath);
    if (!parentKey) continue;
    let children = parentChildrenMap.get(parentKey);
    if (!children) {
      children = new Set<string>();
      parentChildrenMap.set(parentKey, children);
    }
    children.add(cwdKey);
  }
  const shared = new Set<string>();
  for (const [parentKey, children] of parentChildrenMap.entries()) {
    if (children.size >= 2) {
      shared.add(parentKey);
    }
  }
  return shared;
}

/**
 * 解析单条任务在全局视图中的归属项目分组（优先显式 projectName，其次自动归并同父目录多仓库，最后按单目录）
 * @param job 任务记录
 * @param sharedParentKeys 公共父目录键集合
 * @returns 分组元信息
 */
function resolveJobGroupMeta(
  job: JobItem,
  sharedParentKeys: Set<string>,
): {
  key: string;
  name: string;
  path: string;
  subName: string;
  projectName?: string;
} {
  const explicitProject = String(job.projectName || '').trim();
  const subName = getProjectDisplayName(job.cwd);
  if (explicitProject) {
    return {
      key: `proj:${explicitProject.toLowerCase()}`,
      name: explicitProject,
      path: job.cwd,
      subName,
      projectName: explicitProject,
    };
  }
  const parentPath = getParentDirPath(job.cwd);
  const parentKey = normalizeProjectKey(parentPath);
  if (parentKey && sharedParentKeys.has(parentKey)) {
    return {
      key: `parent:${parentKey}`,
      name: getProjectDisplayName(parentPath),
      path: parentPath,
      subName,
    };
  }
  const cwdKey = normalizeProjectKey(job.cwd);
  return {
    key: cwdKey ? `dir:${cwdKey}` : 'dir:unknown',
    name: subName,
    path: job.cwd,
    subName: '',
  };
}

/**
 * 汇总全局任务队列中的项目分组选项（支持多文件夹项目自动归并，不再伪造「当前项目」）
 * @returns 去重且按任务数降序排列的项目分组列表
 */
function getProjectOptions(): ProjectOption[] {
  const sharedParentKeys = getSharedParentKeys(state.jobs);
  const map = new Map<string, ProjectOption>();

  for (const job of state.jobs) {
    const meta = resolveJobGroupMeta(job, sharedParentKeys);
    const existing = map.get(meta.key);
    if (existing) {
      existing.count += 1;
      if (meta.subName && !existing.subNames.includes(meta.subName)) {
        existing.subNames.push(meta.subName);
      }
      if (job.cwd && !existing.cwds.includes(job.cwd)) {
        existing.cwds.push(job.cwd);
      }
    } else {
      map.set(meta.key, {
        key: meta.key,
        path: meta.path,
        name: meta.name,
        subNames: meta.subName ? [meta.subName] : [],
        cwds: job.cwd ? [job.cwd] : [],
        projectName: meta.projectName,
        count: 1,
      });
    }
  }

  return Array.from(map.values()).sort((a, b) => b.count - a.count);
}

/**
 * 为尚未绑定宿主 conversationId 的侧边栏生成临时面板会话 ID，保证新对话打开即隔离且不与其他窗口串单
 * @returns 当前侧边栏对应的会话 ID
 */
function ensurePaneConversationId(): string {
  if (state.activeConversationId) return state.activeConversationId;
  if (!state.canSendMessage) return '';
  const generated = `pane_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  // 初次生成临时编号时迁移空会话下已输入的发单草稿，并保留宿主首包和已显式绑定的未归属任务。
  drafts.migrateDispatch('', generated);
  state.activeConversationId = generated;
  state.activeConversationTitle = '当前侧边栏会话';
  state.scopeMode = 'conversation';
  return generated;
}

/**
 * 绑定当前 Antigravity 对话 ID，并在右侧边栏中锁定为「当前对话」隔离模式
 * @param convId 对话 ID
 * @param convTitle 对话简短标题（可选）
 */
function bindConversationScope(convId: string, convTitle = ''): void {
  const cleaned = String(convId || '').trim();
  if (!cleaned) return;
  // 即便再次绑定同一编号，首包也比在途轮询更新。新会话可直接发起自己的请求。
  state.scopeVersion += 1;
  state.pendingForceRefresh = false;
  if (state.activeConversationId !== cleaned) {
    state.jobs = [];
    state.paneScopeMeta = null;
    state.activeProjectCwd = '';
    state.confirmRollbackJobId = '';
    state.rollbackConflicts = [];
    state.boundJobIds = [];
    state.selectedJobId = '';
    state.knownConversationJobIds.clear();
    state.hasInitializedJobSet = false;
    state.userLockedSelection = false;
    state.paneJobListExpanded = false;
    state.paneScopeDrawerOpen = false;
    state.lastDashboardSignature = '';
  }
  state.activeConversationId = cleaned;
  if (convTitle && convTitle.trim()) {
    state.activeConversationTitle = convTitle.trim();
  } else if (!cleaned.startsWith('pane_')) {
    state.activeConversationTitle = '';
  }
  state.scopeMode = 'conversation';
}

/**
 * 返回当前视角下的任务列表：右侧边栏严格仅返回当前对话任务（绝不穿透泄露全局），左侧全屏按项目分组筛选
 * @returns 过滤后的任务数组
 */
function getFilteredJobs(): JobItem[] {
  if (isConversationPane() || state.scopeMode === 'conversation') {
    return state.jobs.filter((j) => {
      const jobConv = String(j.conversationId || '').trim();
      const matchConv = Boolean(state.activeConversationId) && jobConv === state.activeConversationId;
      // 仅允许放行未归属任务或同对话任务，杜绝 boundJobIds 穿透展示其他对话任务
      const matchBound =
        state.boundJobIds.includes(j.id) &&
        (!jobConv || (Boolean(state.activeConversationId) && jobConv === state.activeConversationId));
      return matchConv || matchBound;
    });
  }
  if (state.selectedProjectKey !== 'ALL') {
    const sharedParentKeys = getSharedParentKeys(state.jobs);
    return state.jobs.filter(
      (j) => resolveJobGroupMeta(j, sharedParentKeys).key === state.selectedProjectKey,
    );
  }
  return state.jobs;
}

/**
 * 记录显式传入的项目目录（仅用于发单表单默认路径，不再强行锁定左侧全局视图筛选器）
 * @param projectCwd 服务端显式传入的项目目录
 */
function syncDefaultProjectFilter(projectCwd: string): void {
  if (projectCwd && projectCwd.trim()) {
    state.activeProjectCwd = projectCwd.trim();
  }
}

/**
 * 向手动发单表单添加一个挂载技能
 * @param rawName 技能名
 */
function addSkillToForm(rawName: string): void {
  const cleaned = rawName.trim().replace(/^[/\$]+/, '');
  if (!cleaned) return;
  if (!state.dispatchForm.skills.includes(cleaned)) {
    state.dispatchForm.skills = [...state.dispatchForm.skills, cleaned];
  }
  state.dispatchForm.skillInput = '';
  render();
}

/**
 * 从手动发单表单移除一个已挂载技能
 * @param name 技能名
 */
function removeSkillFromForm(name: string): void {
  state.dispatchForm.skills = state.dispatchForm.skills.filter((s) => s !== name);
  render();
}

/**
 * 计算当前视角应扫描技能的项目目录，用于按需异步加载技能清单
 * @returns 归一化后的目录字符串
 */
function getEffectiveSkillsCwd(): string {
  return (state.dispatchForm.cwd || state.activeProjectCwd || state.config?.defaultCwd || '').trim();
}

/**
 * 同步更新前端存储元信息与目标路径输入框（初始化后仅在强制同步或服务端目录变化时回填，不打断用户清空输入）
 * @param info 后端返回的存储目录元信息
 * @param forceSyncInput 是否强制将输入框同步为当前生效目录
 */
function applyStorageInfo(info?: StorageInfo | null, forceSyncInput = false): void {
  if (!info) return;
  const changedDir = state.storageInfo?.activeDataDir !== info.activeDataDir;
  state.storageInfo = info;
  if (forceSyncInput || !state.storageTargetInitialized || changedDir) {
    state.storageTargetInput = info.activeDataDir || '';
    state.storageTargetInitialized = true;
  }
}

/**
 * 首帧核心态就绪后，按需在后台异步补拉技能清单、完整用量档案及当前选中任务详情，避免阻塞打开速度
 */
function ensureSupplementalDataLoaded(): void {
  if (!state.appConnected) return;
  const scopeVersion = state.scopeVersion;

  // 1. 发单页按需异步加载技能目录（避免首包同步扫盘 170ms）
  const targetSkillCwd = getEffectiveSkillsCwd();
  if (
    state.activeTab === 'dispatch' &&
    !state.skillsLoading &&
    (!state.skillsLoaded || state.skillsLoadedCwd !== targetSkillCwd)
  ) {
    state.skillsLoading = true;
    const inPane = isConversationPane();
    const paneConvId = inPane ? ensurePaneConversationId() : '';
    void app
      .callServerTool({
        name: 'app_get_dashboard_state',
        arguments: {
          ...(inPane && paneConvId ? { conversation_id: paneConvId } : {}),
          ...(inPane && state.boundJobIds.length > 0 ? { bound_job_ids: state.boundJobIds } : {}),
          ...(targetSkillCwd ? { cwd: targetSkillCwd } : {}),
          include_jobs: false,
          include_skills: true,
          include_profile: false,
        },
      })
      .then((res) => {
        if (scopeVersion !== state.scopeVersion) return;
        const sc = (res as { structuredContent?: { availableSkills?: SkillSummary[] } })
          .structuredContent;
        if (Array.isArray(sc?.availableSkills)) {
          state.availableSkills = sc.availableSkills;
          state.skillsLoaded = true;
          state.skillsLoadedCwd = targetSkillCwd;
          // 仅在未聚焦输入控件时重绘，避免正在打字时丢失输入焦点
          const activeTag = document.activeElement?.tagName || '';
          if (state.activeTab === 'dispatch' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag)) {
            render();
          }
        }
      })
      .catch(() => {
        // 技能补拉失败不打断主流程，下次切页或刷新可重试
      })
      .finally(() => {
        state.skillsLoading = false;
      });
  }

  // 2. 若首包跳过 .jsonl 用量扫盘（usagePending），异步补拉完整档案并刷新顶栏状态条
  if (state.codexProfile?.usagePending && !state.profileFullLoading) {
    state.profileFullLoading = true;
    void app
      .callServerTool({
        name: 'app_get_dashboard_state',
        arguments: {
          include_jobs: false,
          include_skills: false,
          include_profile: true,
          profile_mode: 'full',
        },
      })
      .then((res) => {
        if (scopeVersion !== state.scopeVersion) return;
        const sc = (res as { structuredContent?: { codexProfile?: CodexProfile } })
          .structuredContent;
        if (sc?.codexProfile) {
          state.codexProfile = sc.codexProfile;
          state.lastProfileFetchAt = Date.now();
          state.lastDashboardSignature = '';
          const stripWrap = document.querySelector('.status-strip-wrap');
          const nextStrip = renderStatusStrip();
          if (stripWrap && nextStrip !== state.lastStatusStripHtml) {
            state.lastStatusStripHtml = nextStrip;
            stripWrap.outerHTML = nextStrip;
            const toggleBtn = document.getElementById('btn-toggle-status-strip');
            if (toggleBtn) {
              toggleBtn.onclick = () => {
                state.statusStripExpanded = !state.statusStripExpanded;
                render();
              };
            }
          } else if (state.activeTab !== 'monitor') {
            render();
          }
        }
      })
      .catch(() => {
        // 用量异步补拉失败静默忽略，后续定时刷新会自动兜底
      })
      .finally(() => {
        state.profileFullLoading = false;
      });
  }

  // 3. 监工页若当前选中任务仍是摘要态，立即按需补全该条完整详情
  if (state.activeTab === 'monitor') {
    const visible = getFilteredJobs();
    const selected = visible.find((j) => j.id === state.selectedJobId) || visible[0];
    if (selected?.isSummary) {
      state.selectedJobId = selected.id;
      void refreshDashboardState(true, { detailOnly: true });
    }
  }
}

/**
 * 向服务端拉取最新配置与任务状态并更新界面（支持首屏极速核心态、单任务详情补拉与静默轮询）
 * @param forceRender 是否强制重绘
 * @param options 拉取模式选项
 */
async function refreshDashboardState(
  forceRender = false,
  options?: { detailOnly?: boolean; coreBoot?: boolean },
): Promise<void> {
  const version = state.scopeVersion;
  if (state.pollingVersion === version) {
    // 用户主动刷新或切换摘要任务撞上后台轮询时排队补刷，绝不静默丢弃
    if (forceRender) state.pendingForceRefresh = true;
    return;
  }
  state.pollingVersion = version;
  try {
    const inPane = isConversationPane();
    // 侧边栏发轮询前必须保证存在会话 ID（真实 ID 或临时 pane_xxx），绝不发出无过滤的全局查询
    const paneConvId = inPane ? ensurePaneConversationId() : '';
    const detailOnly = Boolean(options?.detailOnly);
    const coreBoot = Boolean(options?.coreBoot);
    // 技能改由独立异步函数 ensureSupplementalDataLoaded 按需拉取，常规刷新和首屏不再同步阻塞扫盘
    const shouldIncludeSkills = false;
    const shouldIncludeProfile =
      !detailOnly &&
      (coreBoot || !state.codexProfile || forceRender || Date.now() - state.lastProfileFetchAt >= 30_000);
    // 始终对非选中任务做摘要瘦身；非监工页首屏时连单条选中详情也一并延迟，彻底消除首屏 600KB+ 载荷
    const useSummaryOnly = true;
    const includeSelectedDetail = !coreBoot || state.activeTab === 'monitor';

    const res = await app.callServerTool({
      name: 'app_get_dashboard_state',
      arguments: {
        ...(inPane && paneConvId ? { conversation_id: paneConvId } : {}),
        ...(inPane && state.boundJobIds.length > 0 ? { bound_job_ids: state.boundJobIds } : {}),
        ...(state.selectedJobId ? { selected_job_id: state.selectedJobId } : {}),
        summary_only: useSummaryOnly,
        include_selected_detail: includeSelectedDetail,
        include_skills: shouldIncludeSkills,
        include_profile: shouldIncludeProfile,
        profile_mode: coreBoot ? 'fast' : 'full',
      },
    });
    // 旧会话的响应不能写入任务、抽屉摘要或用于去重的签名。
    if (version !== state.scopeVersion) return;
    const sc = (
      res as {
        structuredContent?: {
          config?: PluginConfig;
          storageInfo?: StorageInfo;
          runningJobsCount?: number;
          jobs?: JobItem[];
          paneScopeMeta?: PaneScopeMeta;
          codexProfile?: CodexProfile;
          activeProjectCwd?: string;
          availableSkills?: SkillSummary[];
        };
      }
    ).structuredContent;

    const nextJobs = Array.isArray(sc?.jobs) ? sc.jobs : state.jobs;
    const nextConfig = sc?.config || state.config;
    const nextProfile = sc?.codexProfile || state.codexProfile;
    const nextActiveCwd = sc?.activeProjectCwd || state.activeProjectCwd;
    const nextScopeMeta = sc?.paneScopeMeta ?? (inPane ? state.paneScopeMeta : null);
    const nextStorageInfo = sc?.storageInfo || state.storageInfo;
    const nextRunningCount =
      typeof sc?.runningJobsCount === 'number' ? sc.runningJobsCount : state.runningJobsCount;

    // 计算轻量结构签名：内容未变时直接跳过 DOM 更新，避免空闲轮询触发重绘
    const nextSignature = computeDashboardSignature(
      nextJobs,
      nextConfig,
      nextProfile,
      nextActiveCwd,
      nextScopeMeta,
      nextStorageInfo,
      nextRunningCount,
    );
    if (!forceRender && nextSignature === state.lastDashboardSignature) {
      return;
    }
    state.lastDashboardSignature = nextSignature;
    if (sc?.paneScopeMeta) {
      state.paneScopeMeta = sc.paneScopeMeta;
    }
    if (sc?.storageInfo) {
      applyStorageInfo(sc.storageInfo);
    }
    if (typeof sc?.runningJobsCount === 'number') {
      state.runningJobsCount = sc.runningJobsCount;
    }

    if (sc?.codexProfile) {
      state.codexProfile = sc.codexProfile;
      state.lastProfileFetchAt = Date.now();
    }
    if (Array.isArray(sc?.availableSkills)) {
      state.availableSkills = sc.availableSkills;
      state.skillsLoaded = true;
      state.skillsLoadedCwd = getEffectiveSkillsCwd();
    }
    if (sc?.activeProjectCwd && !state.activeProjectCwd) {
      syncDefaultProjectFilter(sc.activeProjectCwd);
    }
    if (sc?.config) {
      const firstLoad = !state.config;
      state.config = sc.config;
      syncSettingsForm(sc.config, firstLoad);
      syncDispatchDefaults(sc.config, firstLoad);
    }

    const prevSelectedId = state.selectedJobId;
    const prevTab = state.activeTab;

    if (Array.isArray(sc?.jobs)) {
      state.jobs = sc.jobs;
      const visible = getFilteredJobs();

      if (!state.hasInitializedJobSet) {
        // 首次加载只建立已知任务基线，避免把历史任务误当作新产生任务
        for (const item of state.jobs) {
          state.knownConversationJobIds.add(item.id);
        }
        state.hasInitializedJobSet = true;
      } else {
        // 仅追踪本视角/本对话下新出现的 running 任务，不跨对话串单
        const newlyStarted = visible.find(
          (j) => j.status === 'running' && !state.knownConversationJobIds.has(j.id),
        );
        for (const item of state.jobs) {
          state.knownConversationJobIds.add(item.id);
        }

        if (newlyStarted) {
          const currentSelected = visible.find((j) => j.id === state.selectedJobId);
          // 仅当用户当前主动盯着另一条仍在运行的任务时保留其锁定，其余情况自动追踪新运行中任务
          const viewingAnotherRunning =
            state.userLockedSelection &&
            Boolean(currentSelected) &&
            currentSelected?.status === 'running' &&
            currentSelected?.id !== newlyStarted.id;
          if (!viewingAnotherRunning) {
            state.selectedJobId = newlyStarted.id;
            state.userLockedSelection = false;
          }
          if (state.activeTab === 'dispatch' && newlyStarted.source === 'model') {
            state.activeTab = 'monitor';
          }
        }
      }

      if (visible.length > 0 && !visible.some((j) => j.id === state.selectedJobId)) {
        state.selectedJobId = visible[0].id;
        state.userLockedSelection = false;
      }
    }

    // 停留在任务监工页且未切换选中任务时优先执行局部增量更新，避免每 2.5 秒销毁重建整棵 DOM 树
    const canPatchMonitor =
      !forceRender &&
      prevTab === 'monitor' &&
      state.activeTab === 'monitor' &&
      prevSelectedId === state.selectedJobId &&
      Boolean(state.selectedJobId) &&
      patchMonitorInPlace();

    if (!canPatchMonitor) {
      render();
    }

    if (coreBoot || forceRender) {
      ensureSupplementalDataLoaded();
    }
  } catch (err) {
    if (version === state.scopeVersion) showToast(`刷新状态失败: ${(err as Error).message}`);
  } finally {
    // 只释放本代请求的占用，旧请求晚到时不能取消新会话的补刷。
    if (state.pollingVersion === version) {
      state.pollingVersion = -1;
      if (state.pendingForceRefresh) {
        state.pendingForceRefresh = false;
        void refreshDashboardState(true, { detailOnly: true });
      }
    }
  }
}

/**
 * 从面板手动提交任务给本地 codex-cli（异步后台启动，立即切到监工视图）
 */
async function submitManualTask(): Promise<void> {
  const convId = ensurePaneConversationId();
  const form = state.dispatchForm;
  const submittedPrompt = form.prompt;
  if (!form.cwd.trim()) {
    showToast('请先填写目标工作目录（绝对路径）');
    return;
  }
  if (form.mode === 'exec' && !form.prompt.trim()) {
    showToast('请先输入发给 GPT（Codex）的任务指令');
    return;
  }

  state.submitting = true;
  render();
  try {
    const isReview = form.mode === 'review';
    const convTitle = state.activeConversationTitle || undefined;
    const res = await app.callServerTool({
      name: isReview ? 'codex_review' : 'codex_exec',
      arguments: isReview
        ? {
            cwd: form.cwd.trim(),
            preset_id: form.selectedPresetId || undefined,
            mode: form.reviewMode,
            base_branch: form.baseBranch.trim() || undefined,
            commit_sha: form.commitSha.trim() || undefined,
            prompt: form.prompt.trim() || undefined,
            model: form.model.trim() || undefined,
            reasoning_effort: form.reasoningEffort || undefined,
            skills: form.skills.length > 0 ? form.skills : undefined,
            conversation_id: convId || undefined,
            conversation_title: convTitle,
            timeout_sec: Number(form.timeoutSec) || 300,
            background: true,
            source: 'manual',
          }
        : {
            cwd: form.cwd.trim(),
            prompt: form.prompt.trim(),
            preset_id: form.selectedPresetId || undefined,
            model: form.model.trim() || undefined,
            reasoning_effort: form.reasoningEffort || undefined,
            sandbox: form.sandbox,
            worktree: form.worktree,
            skills: form.skills.length > 0 ? form.skills : undefined,
            conversation_id: convId || undefined,
            conversation_title: convTitle,
            timeout_sec: Number(form.timeoutSec) || 300,
            skip_git_repo_check: form.skipGitRepoCheck,
            background: true,
            source: 'manual',
          },
    });

    const sc = (res as { structuredContent?: { job?: JobItem; error?: string } }).structuredContent;
    if (sc?.job) {
      // 只清除本次发出的内容，保留等待期间输入的新指令和其他会话的表单。
      if (form.prompt === submittedPrompt) form.prompt = '';
      if (convId !== state.activeConversationId) return;
      if (isConversationPane()) {
        // 右侧边栏始终保持当前对话隔离，绝不回退到项目/全局视图
        state.scopeMode = 'conversation';
        if (!sc.job.conversationId) {
          addBoundJobId(sc.job.id);
        }
      } else {
        // 左侧全屏视图下若当前筛选分组不包含新任务，则切回全部确保立即可见
        if (state.selectedProjectKey !== 'ALL') {
          const groupKey = resolveJobGroupMeta(sc.job, getSharedParentKeys([...state.jobs, sc.job])).key;
          if (groupKey !== state.selectedProjectKey) {
            state.selectedProjectKey = 'ALL';
          }
        }
      }
      state.selectedJobId = sc.job.id;
      state.activeTab = 'monitor';
      showToast(`已派发任务 ${sc.job.id}`);
      await refreshDashboardState(true);
    } else {
      showToast(sc?.error || '派发任务失败，请检查工作目录与参数');
    }
  } catch (err) {
    showToast(`派发失败: ${(err as Error).message}`);
  } finally {
    state.submitting = false;
    render();
  }
}

/**
 * 在面板内直接对已选任务发起 codex_resume 返工
 * @param job 目标任务
 */
async function submitResumeTask(job: JobItem): Promise<void> {
  // 不带线程编号时服务端会续聊同目录的最近线程，因此界面与提交入口都必须拦截。
  const threadId = followupThreadId(job);
  if (!threadId) {
    showToast('当前任务没有可续聊的持久线程，无法返工');
    return;
  }
  const draft = jobDraft(job);
  const feedback = draft.resumeInput.trim();
  if (!feedback) {
    showToast('请先输入返工或追问说明');
    return;
  }
  state.submitting = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'codex_resume',
      arguments: {
        cwd: job.cwd,
        prompt: feedback,
        thread_id: threadId,
        model: job.model || undefined,
        conversation_id: job.conversationId || state.activeConversationId || undefined,
        conversation_title: job.conversationTitle || state.activeConversationTitle || undefined,
        background: true,
        source: 'manual',
      },
    });
    const sc = (res as { structuredContent?: { job?: JobItem; error?: string } }).structuredContent;
    if (sc?.job) {
      if (draft.resumeInput.trim() === feedback) draft.resumeInput = '';
      if (draft !== jobDraft(job)) return;
      // 同会话内切换查看其他任务时保留用户当前焦点，仍弹出提示并刷新队列
      if (state.lastRenderedJobId === job.id) {
        state.selectedJobId = sc.job.id;
      }
      showToast(`已发起返工任务 ${sc.job.id}`);
      await refreshDashboardState(true);
    } else {
      showToast(sc?.error || '发起返工失败');
    }
  } catch (err) {
    showToast(`返工失败: ${(err as Error).message}`);
  } finally {
    state.submitting = false;
    render();
  }
}

/**
 * 将未归属任何对话的任务显式认领到当前侧边栏会话（服务端严格防跨对话劫持）
 * @param jobId 待认领的任务 ID
 */
async function claimUnboundJob(jobId: string): Promise<void> {
  const cleanedId = String(jobId || '').trim();
  if (!cleanedId || state.claimingJobId) return;
  const convId = ensurePaneConversationId();
  if (!convId) return;
  state.claimingJobId = cleanedId;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_bind_job_conversation',
      arguments: {
        job_id: cleanedId,
        conversation_id: convId,
        conversation_title: state.activeConversationTitle || undefined,
      },
    });
    const sc = (res as { structuredContent?: { bound?: boolean; error?: string } }).structuredContent;
    if (convId !== state.activeConversationId) return;
    if (sc?.bound) {
      state.selectedJobId = cleanedId;
      state.paneScopeDrawerOpen = false;
      state.lastDashboardSignature = '';
      showToast(`已将任务 ${cleanedId} 认领到当前侧边栏`);
      await refreshDashboardState(true);
    } else {
      showToast(sc?.error || '认领失败：该任务可能已归属其他对话');
    }
  } catch (err) {
    showToast(`认领失败: ${(err as Error).message}`);
  } finally {
    state.claimingJobId = '';
    render();
  }
}

/**
 * 删除单条已结束的未归属任务（服务端强制校验 unbound_only，绝不误删已归属对话任务）
 * @param jobId 待删除的未归属任务 ID
 */
async function deleteUnboundJob(jobId: string): Promise<void> {
  const cleanedId = String(jobId || '').trim();
  if (!cleanedId || state.deletingUnboundJobId || state.clearingUnbound) return;
  state.deletingUnboundJobId = cleanedId;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_delete_job',
      arguments: {
        job_id: cleanedId,
        unbound_only: true,
      },
    });
    const sc = (res as { structuredContent?: { deletedCount?: number; error?: string } }).structuredContent;
    if ((sc?.deletedCount || 0) > 0) {
      state.lastDashboardSignature = '';
      showToast(`已删除未归属任务 ${cleanedId}`);
      await refreshDashboardState(true);
    } else {
      showToast(sc?.error || '未能删除：该任务可能仍在运行或已归属其他对话');
    }
  } catch (err) {
    showToast(`删除失败: ${(err as Error).message}`);
  } finally {
    state.deletingUnboundJobId = '';
    render();
  }
}

/**
 * 一键清空全部已结束的未归属任务（跳过运行中与已归属任意对话的任务）
 */
async function clearFinishedUnboundJobs(): Promise<void> {
  if (state.clearingUnbound || state.deletingUnboundJobId) return;
  state.clearingUnbound = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_delete_job',
      arguments: {
        job_id: 'ALL_FINISHED',
        unbound_only: true,
      },
    });
    const sc = (res as { structuredContent?: { deletedCount?: number; error?: string } }).structuredContent;
    const count = sc?.deletedCount || 0;
    state.lastDashboardSignature = '';
    showToast(count > 0 ? `已清空 ${count} 条已结束的未归属任务` : '当前没有可清理的已结束未归属任务');
    await refreshDashboardState(true);
  } catch (err) {
    showToast(`清空失败: ${(err as Error).message}`);
  } finally {
    state.clearingUnbound = false;
    render();
  }
}

/**
 * 在侧边栏中主动切换到某个已有真实主对话上下文，并保持严格单对话隔离
 * @param convId 目标主对话 ID
 * @param convTitle 目标主对话标题
 */
async function attachToConversation(convId: string, convTitle = ''): Promise<void> {
  const cleaned = String(convId || '').trim();
  if (!cleaned) return;
  bindConversationScope(cleaned, convTitle);
  render();
  showToast(`已关联到会话 ${convTitle || cleaned.slice(0, 8)}`);
  await refreshDashboardState(true);
}

/**
 * 向运行中的 app-server 任务发送中途纠偏指令（codex_job_steer）
 * @param job 运行中的目标任务
 */
async function submitSteerTask(job: JobItem): Promise<void> {
  // 键盘回车和点击共用能力校验，避免在轮次结束后发送旧指令。
  if (!canSteerJob(job)) {
    showToast('轮次初始化中或已结束，暂时无法纠偏');
    return;
  }
  const draft = jobDraft(job);
  const prompt = draft.steerInput.trim();
  if (!prompt) {
    showToast('请先输入纠偏说明');
    return;
  }
  if (state.steeringJobId) return;
  state.steeringJobId = job.id;
  render();
  try {
    const res = await app.callServerTool({
      name: 'codex_job_steer',
      arguments: {
        job_id: job.id,
        prompt,
      },
    });
    const sc = (res as { structuredContent?: { error?: string; jobId?: string } }).structuredContent;
    if (sc?.error || sc?.jobId !== job.id) {
      showToast(sc?.error || '纠偏未得到确认');
    } else {
      if (draft.steerInput.trim() === prompt) draft.steerInput = '';
      if (draft !== jobDraft(job)) return;
      showToast('已向运行中的任务发送纠偏指令');
      await refreshDashboardState(true, { detailOnly: true });
    }
  } catch (err) {
    showToast(`发送纠偏失败: ${(err as Error).message}`);
  } finally {
    state.steeringJobId = '';
    render();
  }
}

/**
 * 基于已结束且持久化的任务发起会话分叉（codex_fork），在独立线程尝试替代方案
 * @param job 父任务记录
 */
async function submitForkTask(job: JobItem): Promise<void> {
  const draft = jobDraft(job);
  const prompt = draft.resumeInput.trim();
  if (!prompt) {
    showToast('请先在下方输入分叉后的任务指令');
    return;
  }
  if (!followupThreadId(job)) {
    showToast('当前任务为临时会话或尚无持久 Thread ID，无法分叉');
    return;
  }
  state.submitting = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'codex_fork',
      arguments: {
        job_id: job.id,
        cwd: job.cwd,
        prompt,
        // 显式继承父任务权限，避免只读任务落入可写的默认配置。
        sandbox: job.sandbox || undefined,
        model: job.model || undefined,
        conversation_id: job.conversationId || state.activeConversationId || undefined,
        conversation_title: job.conversationTitle || state.activeConversationTitle || undefined,
        group_id: job.groupId || undefined,
        background: true,
        source: 'manual',
      },
    });
    const sc = (res as { structuredContent?: { job?: JobItem; error?: string } }).structuredContent;
    if (sc?.job) {
      if (draft.resumeInput.trim() === prompt) draft.resumeInput = '';
      if (draft !== jobDraft(job)) return;
      if (state.lastRenderedJobId === job.id) {
        state.selectedJobId = sc.job.id;
      }
      state.lastDashboardSignature = '';
      showToast(`已创建分叉任务 ${sc.job.id}`);
      await refreshDashboardState(true);
    } else {
      showToast(sc?.error || '创建分叉任务失败');
    }
  } catch (err) {
    showToast(`分叉失败: ${(err as Error).message}`);
  } finally {
    state.submitting = false;
    render();
  }
}

/**
 * 跳转到当前视角下的精确父任务，不可见时复制可用的父编号。
 * @param child 当前分叉任务
 */
async function jumpToParentJob(child: JobItem): Promise<void> {
  const parent = findParentJob(getFilteredJobs(), child);
  if (parent) {
    state.selectedJobId = parent.id;
    state.userLockedSelection = true;
    state.confirmRollbackJobId = '';
    state.rollbackConflicts = [];
    render();
    if (parent.isSummary) {
      void refreshDashboardState(true, { detailOnly: true });
    }
    return;
  }
  const identifier = child.parentThreadId?.trim() || child.parentJobId?.trim();
  if (!identifier) return;
  const label = child.parentThreadId?.trim() ? '父线程 ID' : '父任务 ID';
  try {
    await navigator.clipboard.writeText(identifier);
    showToast(`父任务不在当前视角，已复制${label}：${identifier.slice(0, 12)}`);
  } catch {
    showToast(`${label}：${identifier}`);
  }
}

/**
 * 一键把任务结果发回 Antigravity 主对话，请主模型执行 git diff 验收
 * @param job 已完成的任务
 */
async function sendToMainAgentForReview(job: JobItem): Promise<void> {
  if (!state.canSendMessage) {
    showToast('当前视图不支持直接发送对话消息，请在对话右侧边栏中使用此按钮');
    return;
  }
  const filesPart =
    job.changedFiles.length > 0 ? `\n改动文件：${job.changedFiles.join(', ')}` : '';
  const message = [
    `请帮我验收 Codex 刚完成的任务（任务 ID：${job.id}，Thread ID：${job.threadId || '无'}）。`,
    `工作目录：${job.cwd}${filesPart}`,
    `请检查实际 git status / git diff 以及必要的测试，告诉我改动是否靠谱、有没有遗漏。`,
  ].join('\n');

  try {
    await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: message }],
    });
    showToast('已发送验收请求到当前主对话');
  } catch (err) {
    showToast(`发送失败: ${(err as Error).message}`);
  }
}

/**
 * 调用 Antigravity 扩展接口在侧边栏直接打开改动文件；不支持时回退复制路径
 * @param filePath 改动文件路径
 * @param cwd 工作目录
 */
async function openChangedFile(filePath: string, cwd: string): Promise<void> {
  const uri = toFileUri(filePath, cwd);
  try {
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough(),
    );
    if (res?.isError) {
      throw new Error('当前视图无侧边栏');
    }
  } catch {
    try {
      await navigator.clipboard.writeText(filePath);
      showToast(`已复制路径：${filePath}`);
    } catch {
      showToast(`文件路径：${filePath}`);
    }
  }
}

/**
 * 取消运行中的任务
 * @param jobId 任务 ID
 */
async function cancelRunningJob(jobId: string): Promise<void> {
  try {
    await app.callServerTool({
      name: 'codex_job_cancel',
      arguments: { job_id: jobId },
    });
    showToast(`已终止任务 ${jobId}`);
    await refreshDashboardState();
  } catch (err) {
    showToast(`终止失败: ${(err as Error).message}`);
  }
}

/**
 * 按任务前无侵入 Git 快照安全回滚指定任务的磁盘改动
 * @param job 目标任务
 * @param force 是否忽略二次手工修改冲突强行覆盖
 */
async function rollbackJobAction(job: JobItem, force = false): Promise<void> {
  if (state.rollingBackJobId) return;
  state.rollingBackJobId = job.id;
  render();
  try {
    const res = await app.callServerTool({
      name: 'codex_job_rollback',
      arguments: {
        job_id: job.id,
        force,
      },
    });
    const sc = (
      res as {
        structuredContent?: {
          rolledBack?: boolean;
          conflicts?: string[];
          message?: string;
          error?: string;
        };
      }
    ).structuredContent;

    if (sc?.conflicts && sc.conflicts.length > 0) {
      state.confirmRollbackJobId = job.id;
      state.rollbackConflicts = sc.conflicts;
      showToast(`检测到 ${sc.conflicts.length} 个文件被二次修改，请确认是否强制覆盖`);
    } else if (sc?.rolledBack) {
      state.confirmRollbackJobId = '';
      state.rollbackConflicts = [];
      showToast(sc.message || '已成功回滚本次任务改动');
      await refreshDashboardState(true);
    } else {
      state.confirmRollbackJobId = '';
      state.rollbackConflicts = [];
      showToast(sc?.message || sc?.error || '未能执行回滚');
    }
  } catch (err) {
    showToast(`回滚失败: ${(err as Error).message}`);
  } finally {
    state.rollingBackJobId = '';
    render();
  }
}

/**
 * 清理已完成的历史任务（右侧边栏仅清理本对话及本面板绑定任务，左侧全局视图按所选分组或全部清理）
 */
async function clearFinishedJobs(): Promise<void> {
  const options = getProjectOptions();
  const activeOption = options.find((o) => o.key === state.selectedProjectKey);
  const inConvPane = isConversationPane() || state.scopeMode === 'conversation';
  const convFilter = inConvPane ? state.activeConversationId : '';
  const boundIds = inConvPane ? [...state.boundJobIds] : [];
  if (inConvPane && !convFilter && boundIds.length === 0) {
    showToast('当前对话暂无可清理的历史记录');
    return;
  }
  const projectNameFilter =
    !inConvPane && state.selectedProjectKey !== 'ALL' ? activeOption?.projectName || '' : '';
  const cwdsFilter =
    !inConvPane && state.selectedProjectKey !== 'ALL' && !projectNameFilter
      ? activeOption?.cwds || []
      : [];
  try {
    await app.callServerTool({
      name: 'app_delete_job',
      arguments: {
        job_id: 'ALL_FINISHED',
        conversation_id: convFilter || undefined,
        job_ids: boundIds.length > 0 ? boundIds : undefined,
        project_name: projectNameFilter || undefined,
        cwds: cwdsFilter.length > 0 ? cwdsFilter : undefined,
      },
    });
    if (inConvPane && state.boundJobIds.length > 0) {
      // 同步剔除已结束的本地绑定任务 ID，仅保留仍在运行中的任务
      const runningIds = new Set(
        state.jobs.filter((j) => j.status === 'running').map((j) => j.id),
      );
      state.boundJobIds = state.boundJobIds.filter((id) => runningIds.has(id));
    }
    state.selectedJobId = '';
    showToast(
      inConvPane
        ? '已清空当前对话的历史记录'
        : activeOption
          ? `已清空分组 ${activeOption.name} 的历史记录`
          : '已清空全部已完成的历史记录',
    );
    await refreshDashboardState(true);
  } catch (err) {
    showToast(`清理失败: ${(err as Error).message}`);
  }
}

/**
 * 手动向云端实时拉取最新 5 小时与 7 天周用量（适合多人共享账号场景）
 * @param silent 是否静默执行（首屏自动同步时为 true，不弹 toast）
 */
async function refreshLiveUsage(silent = false): Promise<void> {
  if (state.usageRefreshing) return;
  state.usageRefreshing = true;
  if (!silent) render();
  try {
    const res = await app.callServerTool({
      name: 'app_refresh_usage',
      arguments: {},
    });
    const sc = (res as { structuredContent?: { codexProfile?: CodexProfile; error?: string } })
      .structuredContent;
    if (sc?.codexProfile) {
      state.codexProfile = sc.codexProfile;
      state.lastProfileFetchAt = Date.now();
      if (!silent) showToast('已从云端同步最新 5h / 周用量');
      // 静默刷新仅在状态条存在时直接局部刷新状态条，避免整页重绘打断操作
      const stripHost = document.querySelector('.status-strip-wrap');
      if (silent && stripHost) {
        const tmp = document.createElement('div');
        state.lastStatusStripHtml = renderStatusStrip();
        tmp.innerHTML = state.lastStatusStripHtml.trim();
        const nextStrip = tmp.firstElementChild;
        if (nextStrip) {
          stripHost.replaceWith(nextStrip);
          const toggleBtn = document.getElementById('btn-toggle-status-strip');
          if (toggleBtn) {
            toggleBtn.onclick = () => {
              state.statusStripExpanded = !state.statusStripExpanded;
              render();
            };
          }
          return;
        }
      }
      render();
    } else if (!silent) {
      showToast(sc?.error || '实时刷新用量失败，当前显示本地快照');
    }
  } catch (err) {
    if (!silent) showToast(`实时刷新用量失败: ${(err as Error).message}`);
  } finally {
    state.usageRefreshing = false;
    if (!silent) render();
  }
}

/**
 * 运行本机 codex doctor 只读环境诊断
 */
async function runDoctorCheck(): Promise<void> {
  state.doctorLoading = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'codex_doctor',
      arguments: {},
    });
    const sc = (res as { structuredContent?: DoctorReport }).structuredContent;
    if (sc) {
      state.doctor = sc;
    }
  } catch (err) {
    showToast(`诊断失败: ${(err as Error).message}`);
  } finally {
    state.doctorLoading = false;
    render();
  }
}

/**
 * 保存配置页修改到插件持久化目录
 */
async function saveSettingsFromDom(): Promise<void> {
  if (!state.config) return;
  // 先从当前双向绑定状态采集待保存数据，再切换 savingConfig 状态重绘按钮
  const f = state.settingsForm;
  const patch = {
    enableHooks: f.enableHooks,
    slimRuntime: f.slimRuntime,
    ephemeral: f.ephemeral,
    defaultSyncWaitSec: f.defaultSyncWaitSec,
    defaultModel: f.defaultModel.trim(),
    defaultReasoningEffort: normalizeReasoningEffort(f.defaultReasoningEffort),
    defaultSandbox: f.defaultSandbox === 'read-only' ? 'read-only' : 'workspace-write',
    defaultWorktree: Boolean(f.defaultWorktree),
    defaultTimeoutSec: Number(f.defaultTimeoutSec) || 300,
    defaultIdleTimeoutSec:
      Number.isFinite(Number(f.defaultIdleTimeoutSec)) ? Number(f.defaultIdleTimeoutSec) : 90,
    autoCancelOnStall: Boolean(f.autoCancelOnStall),
    defaultCwd: f.defaultCwd.trim(),
    skipGitRepoCheck: Boolean(f.skipGitRepoCheck),
    autoInjectRules: Boolean(f.autoInjectRules),
    excludedRules: f.excludedRulesText
      .split(/[\r\n,，]+/)
      .map((item) => item.trim().replace(/\.md$/i, ''))
      .filter(Boolean),
  };

  state.savingConfig = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_save_config',
      arguments: { config: patch },
    });
    const sc = (res as { structuredContent?: { config?: PluginConfig; error?: string } })
      .structuredContent;
    if (sc?.config) {
      state.config = sc.config;
      syncSettingsForm(sc.config, true);
      if (!state.dispatchForm.cwd && sc.config.defaultCwd) {
        state.dispatchForm.cwd = sc.config.defaultCwd;
      }
      showToast('插件独立配置已保存（未修改 ~/.codex/config.toml）');
    } else {
      showToast(sc?.error || '保存失败：服务端未返回更新后的配置');
    }
  } catch (err) {
    showToast(`保存失败: ${(err as Error).message}`);
  } finally {
    state.savingConfig = false;
    render();
  }
}

/**
 * 提交插件自定义数据存储目录切换或恢复默认目录请求，并处理存量冲突与热重载
 * @param options 切换选项（恢复默认、迁移模式、是否显式覆盖冲突）
 */
async function applyStorageDirChange(options: {
  reset?: boolean;
  mode?: 'migrate' | 'switch';
  overwrite?: boolean;
  targetDir?: string;
}): Promise<void> {
  if (state.storageSwitching) return;
  const reset = Boolean(options.reset);
  const mode = options.mode || state.storageMigrationMode || 'migrate';
  const targetDir = reset ? '' : String(options.targetDir ?? state.storageTargetInput).trim();

  if (!reset && !targetDir) {
    showToast('请先填写目标数据目录的绝对路径。');
    return;
  }

  state.storageSwitching = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_set_data_dir',
      arguments: {
        ...(reset ? { reset: true } : { target_dir: targetDir }),
        mode,
        overwrite: Boolean(options.overwrite),
      },
    });
    const sc = (
      res as {
        isError?: boolean;
        content?: Array<{ text?: string }>;
        structuredContent?: {
          changed?: boolean;
          error?: string;
          targetDir?: string;
          existingFiles?: string[];
          storageInfo?: StorageInfo;
          config?: PluginConfig;
        };
      }
    );
    const data = sc.structuredContent;
    const textMsg = sc.content?.[0]?.text || '';

    if (data?.storageInfo) {
      applyStorageInfo(data.storageInfo, !sc.isError);
    }

    if (sc.isError) {
      if (data?.error === 'TARGET_HAS_EXISTING_DATA') {
        state.storageConflict = {
          targetDir: data.targetDir || targetDir || state.storageInfo?.defaultDataDir || '',
          existingFiles: Array.isArray(data.existingFiles) ? data.existingFiles : [],
          reset,
        };
        showToast('目标目录已存在历史数据，请选择直接切换或覆盖迁移。');
      } else {
        state.storageConflict = null;
        showToast(textMsg || data?.error || '切换数据目录失败');
      }
      return;
    }

    state.storageConflict = null;
    if (data?.config) {
      state.config = data.config;
      syncSettingsForm(data.config, true);
    }
    // 切换目录后清空任务基线、签名与技能缓存，立即从新目录全量刷新状态
    state.selectedJobId = '';
    state.hasInitializedJobSet = false;
    state.knownConversationJobIds.clear();
    state.skillsLoaded = false;
    state.skillsLoadedCwd = '';
    state.lastDashboardSignature = '';
    showToast(textMsg || '插件数据目录已更新');
    await refreshDashboardState(true);
  } catch (err) {
    showToast(`切换数据目录失败: ${(err as Error).message}`);
  } finally {
    state.storageSwitching = false;
    render();
  }
}

/**
 * 渲染指挥发单页的运行参数与技能挂载表单体（供全屏右栏与会话侧栏渐进披露共用）
 */
function renderDispatchAdvancedFields(): string {
  const f = state.dispatchForm;
  return `
    <div class="field-grid-2">
      <div class="field">
        <label for="in-model">模型覆盖</label>
        <input id="in-model" type="text" list="codex-models-list" value="${esc(f.model)}" placeholder="${esc(state.codexProfile?.defaultModel || '例如 gpt-5.3-codex')}" />
        <div class="field-hint" title="留空继承本机默认：${esc(state.codexProfile?.defaultModel || '未配置')}">留空继承：${esc(state.codexProfile?.defaultModel || '未配置')}</div>
      </div>
      <div class="field">
        <label for="in-effort">推理强度</label>
        <select id="in-effort">
          ${renderReasoningEffortOptions(
            f.reasoningEffort,
            `继承本机 (${state.codexProfile?.reasoningEffort || '默认'})`,
          )}
        </select>
        <div class="field-hint">简单改码用 medium，复杂排障用 high+</div>
      </div>
    </div>

    <div class="field-grid-2">
      <div class="field">
        <label for="in-sandbox">沙箱权限</label>
        <select id="in-sandbox" ${f.mode === 'review' ? 'disabled' : ''}>
          <option value="workspace-write" ${f.sandbox === 'workspace-write' ? 'selected' : ''}>workspace-write（可写）</option>
          <option value="read-only" ${f.sandbox === 'read-only' ? 'selected' : ''}>read-only（只读）</option>
        </select>
      </div>
      <div class="field">
        <label for="in-timeout">超时秒数</label>
        <input id="in-timeout" type="number" min="30" max="1800" value="${esc(f.timeoutSec)}" />
      </div>
    </div>

    <div class="form-section">
      <div class="field">
        <label for="in-skill-picker">挂载领域技能（可选）</label>
        <div class="skill-picker-row">
          <div class="skill-combobox">
            <input id="in-skill-picker" type="text" autocomplete="off" value="${esc(f.skillInput)}" placeholder="搜索或输入技能名..." />
            <div id="skill-dropdown" class="skill-dropdown hidden" role="listbox"></div>
          </div>
          <button id="btn-add-skill" type="button" class="btn">添加</button>
        </div>
        <div class="field-hint">自动注入技能只读规范与脚本绝对路径</div>
        ${
          f.skills.length > 0
            ? `<div class="skill-chip-row">
                ${f.skills
                  .map(
                    (s) =>
                      `<span class="skill-chip">$${esc(s)} <button type="button" class="skill-chip-remove" data-remove-skill="${esc(s)}" aria-label="移除技能 ${esc(s)}" title="移除该技能">×</button></span>`,
                  )
                  .join('')}
              </div>`
            : ''
        }
      </div>
    </div>

    ${
      f.mode === 'exec'
        ? `<div class="toggle-grid">
            <label class="toggle-tile"><input id="in-worktree" type="checkbox" ${f.worktree ? 'checked' : ''} /><span>Git Worktree 隔离</span></label>
            <label class="toggle-tile"><input id="in-skip-git" type="checkbox" ${f.skipGitRepoCheck ? 'checked' : ''} /><span>允许非 Git 目录</span></label>
          </div>`
        : ''
    }
  `;
}

/**
 * 渲染指挥发单标签页（全屏：左右双卡各自独立滚动；会话侧栏：精简单卡 + 渐进披露参数，提交按钮常驻底端）
 */
function renderDispatchView(): string {
  const presets = state.config?.presets || [];
  const f = state.dispatchForm;
  const activePreset = presets.find((p) => p.id === state.dispatchForm.selectedPresetId) || presets[0];

  const reviewExtra =
    f.mode === 'review'
      ? `
      <div class="field-grid-2">
        <div class="field">
          <label for="in-review-mode">审查范围</label>
          <select id="in-review-mode">
            <option value="uncommitted" ${f.reviewMode === 'uncommitted' ? 'selected' : ''}>未提交改动 (--uncommitted)</option>
            <option value="base" ${f.reviewMode === 'base' ? 'selected' : ''}>对比基准分支 (--base)</option>
            <option value="commit" ${f.reviewMode === 'commit' ? 'selected' : ''}>指定提交 (--commit)</option>
          </select>
        </div>
        ${
          f.reviewMode === 'base'
            ? `<div class="field"><label for="in-base-branch">基准分支名</label><input id="in-base-branch" type="text" value="${esc(f.baseBranch)}" placeholder="例如 main" /></div>`
            : f.reviewMode === 'commit'
              ? `<div class="field"><label for="in-commit-sha">Commit SHA</label><input id="in-commit-sha" type="text" value="${esc(f.commitSha)}" placeholder="例如 HEAD~1" /></div>`
              : ''
        }
      </div>
    `
      : '';

  const submitFooterHtml = `
    <div class="card-footer">
      <span class="brand-sub">${f.mode === 'review' ? '将以只读模式发起审查' : '后台异步运行，自动切至监工'}</span>
      <button id="btn-submit-task" type="button" class="btn btn-primary" ${state.submitting ? 'disabled' : ''}>
        ${renderIcon('send', 'ico-sm')}
        ${state.submitting ? '正在派发...' : f.mode === 'review' ? '启动 Codex 审查' : '派发给 Codex 执行'}
      </button>
    </div>
  `;

  if (isConversationPane()) {
    const effectiveModel = f.model || state.codexProfile?.defaultModel || '默认模型';
    const effectiveEffort = f.reasoningEffort || state.codexProfile?.reasoningEffort || '默认';
    const paramSummary = `${effectiveModel} · 思考 ${effectiveEffort} · ${f.sandbox} · ${f.timeoutSec}s${
      f.skills.length > 0 ? ` · 技能 ${f.skills.length}` : ''
    }${f.worktree ? ' · Worktree' : ''}`;

    const presetPillsHtml = presets
      .map(
        (p) => `
        <button type="button" class="preset-pill" aria-pressed="${state.dispatchForm.selectedPresetId === p.id ? 'true' : 'false'}" data-preset="${esc(p.id)}">
          ${esc(p.name)}
        </button>
      `,
      )
      .join('');

    return `
      <div class="card pane-card">
        <div class="card-title">
          <span class="card-title-left">${renderIcon('send')} 快捷发单</span>
          <span class="badge badge-muted">${f.mode === 'review' ? '代码审查' : '执行模式'}</span>
        </div>

        <div class="card-scroll" data-scroll-key="dispatch-main-scroll">
          <div class="preset-pills" role="group" aria-label="任务预设">${presetPillsHtml}</div>
          ${activePreset ? `<div class="preset-active-desc">${esc(activePreset.description)}</div>` : ''}

          <div class="field">
            <label for="in-cwd">目标工作目录</label>
            <input id="in-cwd" type="text" value="${esc(f.cwd)}" placeholder="例如 D:\\projects\\my-app" />
          </div>

          ${reviewExtra}

          <div class="field">
            <label for="in-prompt">${f.mode === 'review' ? '附加审查重点（可选）' : '发给 GPT（Codex）的任务指令'}</label>
            <textarea id="in-prompt" placeholder="描述清楚目标文件、需求边界和需要运行的测试命令...">${esc(f.prompt)}</textarea>
          </div>

          <button id="btn-toggle-pane-advanced" type="button" class="advanced-toggle-bar" aria-expanded="${state.paneAdvancedOpen ? 'true' : 'false'}">
            <span class="advanced-toggle-summary" title="${esc(paramSummary)}">${renderIcon('sliders', 'ico-sm')} ${esc(paramSummary)}</span>
            <span class="advanced-toggle-action">${state.paneAdvancedOpen ? '收起参数' : '调整参数'} ${renderIcon(state.paneAdvancedOpen ? 'chevronUp' : 'chevronDown', 'ico-sm')}</span>
          </button>

          ${state.paneAdvancedOpen ? `<div class="pane-advanced-body">${renderDispatchAdvancedFields()}</div>` : ''}
        </div>

        ${submitFooterHtml}
      </div>
    `;
  }

  const presetsHtml = presets
    .map(
      (p) => `
      <button type="button" class="preset-btn ${state.dispatchForm.selectedPresetId === p.id ? 'active' : ''}" data-preset="${esc(p.id)}">
        <div class="preset-name">${esc(p.name)}</div>
        <div class="preset-desc">${esc(p.description)}</div>
      </button>
    `,
    )
    .join('');

  return `
    <div class="dispatch-layout">
      <div class="card pane-card">
        <div class="card-title">
          <span class="card-title-left">${renderIcon('send')} 任务预设与指令</span>
          <span class="badge badge-muted">${f.mode === 'review' ? '代码审查模式' : '执行模式'}</span>
        </div>

        <div class="card-scroll" data-scroll-key="dispatch-main-scroll">
          <div class="preset-grid">${presetsHtml}</div>

          <div class="field">
            <label for="in-cwd">目标工作目录</label>
            <input id="in-cwd" type="text" value="${esc(f.cwd)}" placeholder="例如 D:\\projects\\my-app" />
            <div class="field-hint">填写工作区绝对路径，留空时无法派发</div>
          </div>

          ${reviewExtra}

          <div class="field">
            <label for="in-prompt">${f.mode === 'review' ? '附加审查重点（可选）' : '发给 GPT（Codex）的任务指令'}</label>
            <textarea id="in-prompt" class="dispatch-prompt-area" placeholder="描述清楚目标文件、需求边界和需要运行的测试命令...">${esc(f.prompt)}</textarea>
          </div>
        </div>
      </div>

      <div class="card pane-card">
        <div class="card-title">
          <span class="card-title-left">${renderIcon('sliders')} 运行参数与挂载</span>
        </div>

        <div class="card-scroll" data-scroll-key="dispatch-side-scroll">
          ${renderDispatchAdvancedFields()}
        </div>

        ${submitFooterHtml}
      </div>
    </div>
  `;
}

/**
 * 生成指定任务的执行步骤时间线 HTML（供全量渲染与局部增量更新共用）
 * @param selected 当前选中的任务
 * @returns 时间线列表内部 HTML
 */
function buildTimelineHtml(selected: JobItem): string {
  // 服务端用 lifecycle 表示启动、结束和回滚，简洁档只保留阶段事件及文件摘要。
  const mode = state.timelineVerbosity;
  const occurrences = new Map<string, number>();
  const rows: string[] = [];
  for (const ev of selected.events || []) {
    if (mode === 'concise' && !['lifecycle', 'stall', 'error', 'file'].includes(ev.type)) continue;

    // 事件没有独立 ID，按时间、类型、标题和同毫秒出现次数区分，避免倒序新增时展开错行。
    const identity = JSON.stringify([selected.id, ev.ts, ev.type, ev.title]);
    const count = occurrences.get(identity) ?? 0;
    occurrences.set(identity, count + 1);
    const key = `${identity}:${count}`;
    const toggle = mode === 'default' && Boolean(ev.detail);
    const expanded = mode === 'detailed' || (toggle && state.expandedTimelineKeys.has(key));
    const head = `<span class="timeline-title" title="${esc(ev.title)}">${esc(ev.title)}</span>
      <span class="timeline-time">${esc(formatShortTime(ev.ts))}</span>`;
    rows.push(`<div class="timeline-item type-${esc(ev.type)}">
      ${toggle
        ? `<button type="button" class="timeline-head" data-event-key="${esc(key)}" aria-expanded="${expanded}">${head}</button>`
        : `<div class="timeline-head">${head}</div>`}
      ${expanded && ev.detail ? `<div class="timeline-detail">${esc(ev.detail)}</div>` : ''}
    </div>`);
  }
  return (
    rows.reverse().join('') ||
    `<div class="empty-state">${selected.isSummary ? '正在加载任务详情...' : '等待事件流...'}</div>`
  );
}

/**
 * 为列表和详情生成只读分组与阶段徽章，旧任务缺失的字段不占位
 * @param job 当前任务快照
 * @returns 已转义的分组和阶段徽章 HTML
 */
function buildGroupBadgesHtml(job: JobItem): string {
  return (
    (job.groupId
      ? `<span class="badge badge-muted badge-clamp" title="任务组：${esc(job.groupId)}">${renderIcon('layers', 'ico-xs')} ${esc(job.groupId)}</span>`
      : '') +
    (job.phase
      ? `<span class="badge badge-accent-subtle badge-clamp" title="阶段：${esc(job.phase)}">${esc(job.phase)}</span>`
      : '')
  );
}

/**
 * 渲染执行引擎徽章（区分 app-server / exec 及自动降级状态）
 * @param job 任务记录
 * @returns 引擎徽章 HTML
 */
function buildEngineBadgeHtml(job: JobItem): string {
  const engine = job.engine === 'app-server' ? 'app-server' : 'exec';
  if (job.engineFallback) {
    return `<span class="badge badge-warn" title="app-server 启动失败已自动降级为 exec">${renderIcon('cpu', 'ico-xs')} ${esc(engine)} · 已降级</span>`;
  }
  const cls = engine === 'app-server' ? 'badge-accent-subtle' : 'badge-muted';
  const tip = engine === 'app-server' ? '长连接引擎，支持中途纠偏与软中断' : '单次命令行执行引擎';
  return `<span class="badge ${cls}" title="${esc(tip)}">${renderIcon('cpu', 'ico-xs')} ${esc(engine)}</span>`;
}

/**
 * 生成任务详情第一层：主状态徽章、关键异常告警与操作按钮
 * @param selected 当前选中的任务
 * @returns 头部操作区 HTML
 */
function buildDetailHeadBadgesHtml(selected: JobItem): string {
  const canRollback =
    selected.status !== 'running' &&
    !selected.rolledBack &&
    !selected.worktree &&
    selected.changedFiles.length > 0 &&
    Boolean(selected.checkpoint?.isGitRepo);

  return `
    <span class="badge badge-${esc(selected.status)}">${selected.status === 'running' ? '<span class="pulse-dot" aria-hidden="true"></span>' : ''}${esc(selected.status)} · ${esc(selected.elapsedSec)}s</span>
    ${selected.stalled && selected.status === 'running' ? `<span class="badge badge-warn">静默 ${esc(selected.idleSec ?? 0)}s 停滞</span>` : ''}
    ${selected.noChangesWarning ? `<span class="badge badge-warn">空改动</span>` : ''}
    ${selected.rolledBack ? `<span class="badge badge-rolledback">已回滚</span>` : ''}
    ${
      selected.status === 'running'
        ? `<button id="btn-cancel-job" type="button" class="btn btn-sm btn-danger">终止</button>`
        : ''
    }
    ${
      canRollback
        ? `<button id="btn-rollback-job" type="button" class="btn btn-sm btn-danger" ${state.rollingBackJobId === selected.id ? 'disabled' : ''}>回滚改动</button>`
        : ''
    }
  `;
}

/**
 * 生成任务详情第二层：紧凑执行摘要条（引擎、分组阶段、沙箱目录、运行模式徽章与分叉链路）
 * @param selected 当前选中的任务
 * @returns 执行摘要条 HTML
 */
function buildExecSummaryStripHtml(selected: JobItem): string {
  const dirName = getProjectDisplayName(selected.cwd);
  const sandboxLabel = selected.worktree ? `${selected.sandbox} · Worktree` : selected.sandbox;
  const runtimeBadges = [
    selected.slimFallback
      ? '<span class="badge badge-warn">精简回退</span>'
      : selected.slimRuntime
        ? '<span class="badge badge-muted">精简模式</span>'
        : '',
    selected.ephemeral ? '<span class="badge badge-muted">临时会话</span>' : '',
    selected.handoffToBackground ? '<span class="badge badge-muted">同步转后台</span>' : '',
  ]
    .filter(Boolean)
    .join('');

  const parentThreadId = selected.parentThreadId?.trim() || '';
  const parentJobId = selected.parentJobId?.trim() || '';
  const parentJob = findParentJob(getFilteredJobs(), selected);
  const title = parentJob
    ? `点击跳转到父任务 ${parentJob.id}（${parentThreadId}）`
    : parentThreadId ? `点击复制父线程 ID：${parentThreadId}` : `点击复制父任务 ID：${parentJobId}`;
  const lineageHtml = parentJobId || parentThreadId
    ? `<button type="button" class="lineage-chip" data-jump-parent-thread="${esc(parentThreadId)}" data-jump-parent-job="${esc(parentJobId)}" title="${esc(title)}">${renderIcon('gitBranch', 'ico-xs')} 分叉自 ${esc((parentJob?.id || parentJobId).slice(-8) || parentThreadId.slice(0, 10))}</button>`
    : '';

  return `
    <div class="exec-summary-row">
      ${buildEngineBadgeHtml(selected)}
      <span class="badge badge-muted" title="任务类型">${esc(selected.kind)}</span>
      ${buildGroupBadgesHtml(selected)}
      ${runtimeBadges}
      ${lineageHtml}
    </div>
    <div class="exec-meta-row">
      <span class="exec-meta-item" title="${esc(selected.cwd)}">${renderIcon('folder', 'ico-xs')} ${esc(dirName)}</span>
      <span class="exec-meta-sep" aria-hidden="true">/</span>
      <span class="exec-meta-item" title="沙箱权限">${renderIcon('shield', 'ico-xs')} ${esc(sandboxLabel)}</span>
      ${selected.model ? `<span class="exec-meta-sep" aria-hidden="true">/</span><span class="exec-meta-item" title="使用模型">${esc(selected.model)}</span>` : ''}
    </div>
  `;
}

/**
 * 生成任务详情中时间线下方动态区块 HTML（纠偏条、改动文件、Diff 统计、告警、错误、结构化输出、最终汇报与返工/分叉区）
 * @param selected 当前选中的任务
 * @returns 动态结果区块 HTML
 */
function buildMonitorDynamicBodyHtml(selected: JobItem): string {
  // 能力由绑定事件时同步到按钮，轮次就绪不必替换用户正聚焦的输入框。
  const steerHtml = selected.status === 'running' && selected.engine === 'app-server'
    ? `
      <div class="steer-bar">
        <div class="steer-bar-label">${renderIcon('send', 'ico-xs')} 运行中纠偏（<span id="steer-readiness">轮次初始化中</span>）</div>
        <div class="steer-bar-row">
          <input id="in-steer" type="text" placeholder="追加纠偏指令，实时引导当前执行..." />
          <button id="btn-steer-job" type="button" class="btn btn-primary btn-sm" disabled>
            ${state.steeringJobId === selected.id ? '发送中...' : '发送纠偏'}
          </button>
        </div>
      </div>
    `
    : '';

  const filesHtml =
    selected.changedFiles.length > 0
      ? `
      <div class="detail-subblock">
        <div class="detail-sublabel">改动文件（${selected.changedFiles.length} · 点击打开）</div>
        <div class="file-chips">
          ${selected.changedFiles
            .map((fp) => {
              const label = formatRelativeFileLabel(fp, selected.cwd);
              return `<button type="button" class="file-chip" data-open-file="${esc(fp)}" title="${esc(fp)}">${esc(label)}</button>`;
            })
            .join('')}
        </div>
      </div>
    `
      : '';

  const diffStatHtml = selected.gitDiffStat
    ? `<div class="detail-subblock"><div class="detail-sublabel">真实 Git Diff 统计</div>${renderCappedTextBlock(
        state.expandedTextBlocks,
        selected.gitDiffStat,
        `${selected.id}:diffStat`,
        'doctor-box',
        'box-diff-stat',
      )}</div>`
    : '';

  const stallWarnHtml =
    selected.stalled && selected.status === 'running'
      ? `<div class="warn-banner"><strong>疑似停滞告警：</strong>已连续 ${esc(selected.idleSec ?? 0)} 秒未收到新输出（累计 ${esc(selected.stallCount || 1)} 次）。可发送纠偏引导，或点击右上角「终止」。</div>`
      : '';

  const noChangesWarnHtml = selected.noChangesWarning
    ? `<div class="warn-banner"><strong>空改动提醒：</strong>本次写码任务正常结束但未检测到文件变动。若 GPT 仅输出了文字方案，可在下方直接下达 <code>codex resume</code> 指令要求落盘修改。</div>`
    : '';

  const errorHtml = selected.error
    ? `<div class="detail-subblock"><div class="detail-sublabel detail-sublabel-err">错误信息</div>${renderCappedTextBlock(
        state.expandedTextBlocks,
        selected.error,
        `${selected.id}:error`,
        'result-box',
        'box-error',
      )}</div>`
    : '';

  const structuredHtml = renderStructuredResultSection(
    selected, state.structuredRawModes.has(selected.id), state.expandedTextBlocks,
  );

  const lastMessageHtml = selected.lastMessage
    ? `<div class="detail-subblock"><div class="detail-sublabel">Codex 最终汇报</div>${renderCappedTextBlock(
        state.expandedTextBlocks,
        selected.lastMessage,
        `${selected.id}:lastMessage`,
        'result-box',
        'box-last-message',
      )}</div>`
    : '';

  const canFollowUp = Boolean(followupThreadId(selected));
  const resumeHtml =
    selected.status !== 'running'
      ? `
      <div class="followup-section">
        ${
          !canFollowUp
            ? `<div class="field-hint" style="margin-bottom:6px;">${selected.ephemeral ? '当前为临时会话（ephemeral）' : '当前任务缺少有效的线程 ID'}，无法返工或分叉，请新建持久任务。</div>`
            : `<div class="field">
                <label for="in-resume">继续返工或从此分叉</label>
                <textarea id="in-resume" style="min-height:60px;" placeholder="输入返工修改意见，或输入替代方案指令后点击「从此分叉」..."></textarea>
              </div>`
        }
        <div class="btn-row">
          <button id="btn-resume-job" type="button" class="btn btn-primary btn-sm" ${!canFollowUp || state.submitting ? 'disabled' : ''}>继续返工</button>
          ${
            canFollowUp
              ? `<button id="btn-fork-job" type="button" class="btn btn-sm" ${state.submitting ? 'disabled' : ''} title="从当前持久会话派生独立分支线程探索替代方案">${renderIcon('gitBranch', 'ico-xs')} 从此分叉</button>`
              : ''
          }
          ${
            state.canSendMessage
              ? `<button id="btn-send-main-review" type="button" class="btn btn-sm">交给主模型验收</button>`
              : `<span class="brand-sub">（验收按钮在右侧边栏可用）</span>`
          }
        </div>
      </div>
    `
      : '';

  return `${steerHtml}${stallWarnHtml}${noChangesWarnHtml}${errorHtml}${structuredHtml}${filesHtml}${diffStatHtml}${lastMessageHtml}${resumeHtml}`;
}

/**
 * 将任务列表按 groupId 聚合分组（保留各组最新任务的相对顺序；无 groupId 的任务保持原顺序独立展示）
 * @param jobs 已过滤的任务数组
 * @returns 分组后的结构数组
 */
function groupJobsForDisplay(jobs: JobItem[]): Array<{ groupId: string; jobs: JobItem[] }> {
  const result: Array<{ groupId: string; jobs: JobItem[] }> = [];
  const groupBucketMap = new Map<string, { groupId: string; jobs: JobItem[] }>();

  for (const job of jobs) {
    const gid = String(job.groupId || '').trim();
    if (!gid) {
      result.push({ groupId: '', jobs: [job] });
      continue;
    }
    const existing = groupBucketMap.get(gid);
    if (existing) {
      existing.jobs.push(job);
    } else {
      const bucket = { groupId: gid, jobs: [job] };
      groupBucketMap.set(gid, bucket);
      result.push(bucket);
    }
  }
  return result;
}

/**
 * 渲染全局面板左侧任务队列 HTML（支持同 groupId 视觉分组头与紧凑状态标识）
 * @param filteredJobs 当前筛选后的任务列表
 * @param selected 当前选中的任务
 * @returns 队列列表内部 HTML
 */
function renderGroupedJobListHtml(filteredJobs: JobItem[], selected: JobItem | null): string {
  const buckets = groupJobsForDisplay(filteredJobs);
  const renderCard = (j: JobItem) => `
    <button type="button" class="job-item ${selected && j.id === selected.id ? 'active' : ''}" data-job-id="${esc(j.id)}">
      <div class="job-item-head">
        <div class="job-item-badges">
          <span class="badge badge-${esc(j.status)}">${j.status === 'running' ? '<span class="pulse-dot" aria-hidden="true"></span>' : ''}${esc(j.status)}</span>
          ${j.stalled && j.status === 'running' ? `<span class="badge badge-warn">停滞</span>` : ''}
          ${j.noChangesWarning ? `<span class="badge badge-warn">空改动</span>` : ''}
          ${j.rolledBack ? `<span class="badge badge-rolledback">已回滚</span>` : ''}
          ${j.phase ? `<span class="badge badge-accent-subtle badge-clamp" title="阶段：${esc(j.phase)}">${esc(j.phase)}</span>` : ''}
        </div>
        <span class="badge badge-muted">${esc(j.engine === 'app-server' ? 'app' : 'exec')} · ${esc(j.kind)}</span>
      </div>
      <div class="job-prompt-preview">${esc(j.prompt || '(代码审查)')}</div>
      <div class="job-meta" title="${esc(j.cwd)}">${esc(j.elapsedSec)}s · ${esc(getProjectDisplayName(j.cwd))}</div>
    </button>
  `;

  return buckets
    .map((bucket) => {
      if (!bucket.groupId) {
        return renderCard(bucket.jobs[0]);
      }
      const runningInGroup = bucket.jobs.filter((j) => j.status === 'running').length;
      return `
        <div class="job-group-block">
          <div class="job-group-header" title="任务组：${esc(bucket.groupId)}">
            <span class="job-group-name">${renderIcon('layers', 'ico-xs')} ${esc(bucket.groupId)}</span>
            <span class="job-group-count tabular">${runningInGroup > 0 ? `${runningInGroup} 运行中 / ` : ''}${bucket.jobs.length} 项</span>
          </div>
          <div class="job-group-items">
            ${bucket.jobs.map(renderCard).join('')}
          </div>
        </div>
      `;
    })
    .join('');
}

/**
 * 渲染侧栏未归属任务认领与已有对话关联抽屉内容（供空状态与非空抽屉共用）
 * @param isTempPane 当前是否为未绑定主对话的临时 pane_ 会话
 * @returns 认领与关联区块 HTML
 */
function renderScopeRecoveryBlocksHtml(isTempPane: boolean): string {
  const meta = state.paneScopeMeta;
  if (!meta) return '';

  const otherRunningBanner =
    meta.otherRunningCount > 0
      ? `<div class="scope-notice-row">${renderIcon('shield', 'ico-xs')} 其他对话有 <strong>${meta.otherRunningCount}</strong> 个运行中任务（已严格隔离，不穿透展示）</div>`
      : '';

  const unboundTotal = meta.unboundTotalCount ?? meta.unboundJobs.length;
  const unboundFinished =
    meta.unboundFinishedCount ?? meta.unboundJobs.filter((u) => u.status !== 'running').length;

  const unboundSection =
    meta.unboundJobs.length > 0
      ? `
      <div class="scope-section">
        <div class="scope-section-head">
          <div class="scope-section-title">未归属任务（${unboundTotal}）· 可认领或清理</div>
          ${
            unboundFinished > 0
              ? `<button id="btn-clear-unbound" type="button" class="btn btn-sm btn-ghost-danger" ${state.clearingUnbound ? 'disabled' : ''}>${
                  state.clearingUnbound ? '清理中...' : `清空已结束 (${unboundFinished})`
                }</button>`
              : ''
          }
        </div>
        <div class="scope-list">
          ${meta.unboundJobs
            .map(
              (u) => `
            <div class="scope-row">
              <div class="scope-row-main">
                <div class="scope-row-head">
                  <span class="status-dot status-dot-${esc(u.status)}" aria-hidden="true"></span>
                  <span class="scope-row-id tabular">${esc(u.phase || u.kind)} · ${esc(u.elapsedSec)}s</span>
                  <span class="scope-row-dir" title="${esc(u.cwd)}">${esc(getProjectDisplayName(u.cwd))}</span>
                </div>
                <div class="scope-row-preview" title="${esc(u.promptPreview || u.id)}">${esc(u.promptPreview || '(代码审查)')}</div>
              </div>
              <div class="scope-row-actions">
                <button type="button" class="btn btn-sm" data-claim-job="${esc(u.id)}" ${state.claimingJobId === u.id ? 'disabled' : ''}>
                  ${state.claimingJobId === u.id ? '认领中' : '认领'}
                </button>
                ${
                  u.status !== 'running'
                    ? `<button type="button" class="btn btn-sm btn-icon-danger" data-delete-unbound-job="${esc(u.id)}" ${state.deletingUnboundJobId === u.id ? 'disabled' : ''} title="删除此未归属历史任务" aria-label="删除未归属任务 ${esc(u.id)}">${renderIcon('trash', 'ico-xs')}</button>`
                    : ''
                }
              </div>
            </div>
          `,
            )
            .join('')}
        </div>
      </div>
    `
      : '';

  const conversationsSection =
    isTempPane && meta.conversations.length > 0
      ? `
      <div class="scope-section">
        <div class="scope-section-title">或关联到已有主对话（仅看该对话）</div>
        <div class="scope-list">
          ${meta.conversations
            .map((c) => {
              const label = c.conversationTitle || `对话 ${c.conversationId.slice(0, 8)}`;
              return `
              <button type="button" class="scope-conv-btn" data-attach-conv="${esc(c.conversationId)}" data-attach-title="${esc(c.conversationTitle)}">
                <span class="scope-conv-name" title="${esc(label)}">${renderIcon('link', 'ico-xs')} ${esc(label)}</span>
                <span class="scope-conv-meta tabular">${c.runningCount > 0 ? `${c.runningCount} 运行中 · ` : ''}${c.totalCount} 条</span>
              </button>
            `;
            })
            .join('')}
        </div>
      </div>
    `
      : '';

  return `${otherRunningBanner}${unboundSection}${conversationsSection}`;
}

/**
 * 渲染侧栏（aux_pane）空状态与未绑定引导卡片
 * @param shortConvLabel 当前会话短标签
 * @returns 空状态卡片 HTML
 */
function renderPaneEmptyOrUnboundCard(shortConvLabel: string): string {
  const isTempPane = state.activeConversationId.startsWith('pane_');
  const recoveryHtml = renderScopeRecoveryBlocksHtml(isTempPane);

  return `
    <div class="card pane-empty-card">
      <div class="pane-empty-head">
        <span class="badge ${isTempPane ? 'badge-warn' : 'badge-completed'}">
          ${renderIcon('shield', 'ico-xs')} ${isTempPane ? '临时侧栏会话（未绑定主对话）' : `已绑定：${esc(shortConvLabel)}`}
        </span>
        <button id="btn-refresh-jobs" type="button" class="btn btn-sm">刷新</button>
      </div>
      <div class="pane-empty-desc">
        ${
          isTempPane
            ? '当前侧栏尚无任务记录。主模型下次派单调用指挥台时会自动绑定；你也可以在下方直接认领未归属任务，或关联已有主对话。'
            : '当前对话暂无 Codex 任务记录。可在「指挥发单」发起任务，或让主模型派发。'
        }
      </div>
      ${recoveryHtml}
    </div>
  `;
}

/**
 * 渲染侧栏（aux_pane）顶部紧凑聚焦条与可展开的分组迷你列表
 * @param filteredJobs 当前对话的任务列表
 * @param selected 当前选中任务
 * @param clearBtnLabel 清空按钮文案
 * @returns 侧栏切换器 HTML
 */
function renderPaneJobSwitcher(
  filteredJobs: JobItem[],
  selected: JobItem,
  clearBtnLabel: string,
): string {
  const runningCount = filteredJobs.filter((j) => j.status === 'running').length;
  const unboundCount = state.paneScopeMeta?.unboundTotalCount ?? state.paneScopeMeta?.unboundJobs.length ?? 0;
  const isTempPane = state.activeConversationId.startsWith('pane_');
  // 临时侧栏认领最后一条任务后，仍需保留切换到已有主对话的入口。
  const canAttach = isTempPane && Boolean(state.paneScopeMeta?.conversations.length);
  const showScopeDrawer = unboundCount > 0 || canAttach;
  const currentTitle =
    selected.phase ||
    (selected.prompt || '(代码审查)').replace(/\s+/g, ' ').trim().slice(0, 32);

  const countText =
    runningCount > 0 ? `${runningCount} 运行中 · 共 ${filteredJobs.length} 条` : `共 ${filteredJobs.length} 条`;

  const buckets = groupJobsForDisplay(filteredJobs);
  const drawerRowsHtml = buckets
    .map((bucket) => {
      const itemsHtml = bucket.jobs
        .map((j) => {
          const preview = (j.prompt || '(代码审查)').replace(/\s+/g, ' ').trim();
          const label = j.phase || j.kind;
          return `
            <button type="button" class="pane-mini-item ${j.id === selected.id ? 'active' : ''}" data-job-id="${esc(j.id)}">
              <span class="status-dot status-dot-${esc(j.status)}" aria-hidden="true"></span>
              <span class="pane-mini-phase" title="${esc(label)}">${esc(label)}</span>
              <span class="pane-mini-preview" title="${esc(preview)}">${esc(preview)}</span>
              <span class="pane-mini-meta tabular">${esc(j.elapsedSec)}s</span>
            </button>
          `;
        })
        .join('');

      if (!bucket.groupId) return itemsHtml;
      return `
        <div class="pane-mini-group">
          <div class="pane-mini-group-title">${renderIcon('layers', 'ico-xs')} ${esc(bucket.groupId)}</div>
          ${itemsHtml}
        </div>
      `;
    })
    .join('');

  return `
    <div class="pane-switcher-wrap">
      <div class="pane-job-bar">
        <button id="btn-toggle-pane-jobs" type="button" class="pane-focus-trigger" aria-expanded="${state.paneJobListExpanded ? 'true' : 'false'}" ${filteredJobs.length <= 1 ? 'disabled' : ''}>
          <span class="status-dot status-dot-${esc(selected.status)}" aria-hidden="true"></span>
          <span class="pane-focus-title" title="${esc(currentTitle)}">${esc(currentTitle)}</span>
          <span class="pane-focus-count tabular" title="${esc(countText)}">${esc(countText)}</span>
          ${filteredJobs.length > 1 ? renderIcon(state.paneJobListExpanded ? 'chevronUp' : 'chevronDown', 'ico-xs') : ''}
        </button>
        ${
          showScopeDrawer
            ? `<button id="btn-toggle-scope-drawer" type="button" class="btn btn-sm btn-subtle-warn" aria-expanded="${state.paneScopeDrawerOpen ? 'true' : 'false'}" title="${canAttach ? '查看任务归属或关联已有对话' : '查看并认领未归属任务'}">${unboundCount > 0 ? `未归属 ${esc(unboundCount)}` : '关联已有对话'}</button>`
            : ''
        }
        <button id="btn-refresh-jobs" type="button" class="btn btn-sm" title="刷新当前会话任务">刷新</button>
        <button id="btn-clear-jobs" type="button" class="btn btn-sm" title="${esc(clearBtnLabel)}">清空</button>
      </div>
      ${
        state.paneJobListExpanded && filteredJobs.length > 1
          ? `<div class="pane-job-drawer" data-scroll-key="pane-job-drawer">${drawerRowsHtml}</div>`
          : ''
      }
      ${
        state.paneScopeDrawerOpen && showScopeDrawer
          ? `<div class="pane-scope-drawer" data-scroll-key="pane-scope-drawer">${renderScopeRecoveryBlocksHtml(isTempPane)}</div>`
          : ''
      }
    </div>
  `;
}

/**
 * 为选中任务 selected 生成元数据折叠区，供首屏和轮询共用。
 * @returns 包含指令、线程与纠偏状态的 HTML
 */
function renderJobMetadata(selected: JobItem): string {
  const promptPreview = String(selected.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 48);
  const skillsHtml =
    selected.skills && selected.skills.length > 0
      ? `<div class="skill-chip-row" style="margin-top:6px;">${selected.skills.map((s) => `<span class="skill-chip">$${esc(s)}</span>`).join('')}</div>`
      : '';
  const rulesHtml = renderJobRulesBadges(selected.rulesMeta);
  return `
    <details id="details-prompt" class="meta-drawer" ${state.promptDetailsOpen ? 'open' : ''}>
      <summary class="meta-drawer-summary">
        <span class="meta-drawer-label">${selected.source === 'model' ? '主模型指令与运行详情' : '任务指令与运行详情'}</span>
        ${promptPreview ? `<span class="meta-drawer-preview">${esc(promptPreview)}</span>` : ''}
      </summary>
      <div class="meta-drawer-body">
        <div class="meta-kv-grid">
          <span class="meta-kv-label">目录</span><span class="meta-kv-val" title="${esc(selected.cwd)}">${esc(selected.cwd)}</span>
          ${selected.threadId ? `<span class="meta-kv-label">Thread</span><span class="meta-kv-val tabular">${esc(selected.threadId)}</span>` : ''}
          ${selected.turnId ? `<span class="meta-kv-label">Turn</span><span class="meta-kv-val tabular">${esc(selected.turnId)}</span>` : ''}
          ${selected.status === 'running' && selected.engine === 'app-server' ? `<span class="meta-kv-label">纠偏</span><span class="meta-kv-val">${canSteerJob(selected) ? '可用' : '轮次初始化中'}</span>` : ''}
          ${selected.parentJobId ? `<span class="meta-kv-label">父任务</span><span class="meta-kv-val tabular">${esc(selected.parentJobId)}</span>` : ''}
          ${selected.parentThreadId ? `<span class="meta-kv-label">父线程</span><span class="meta-kv-val tabular">${esc(selected.parentThreadId)}</span>` : ''}
        </div>
        ${skillsHtml}
        ${rulesHtml}
        ${
          selected.prompt
            ? `<div style="margin-top:6px;">${renderCappedTextBlock(
                state.expandedTextBlocks,
                selected.prompt,
                `${selected.id}:prompt`,
                'result-box',
                'box-prompt',
                'max-height:140px;',
              )}</div>`
            : ''
        }
      </div>
    </details>
  `;
}

/** 在行内输入失焦时应用最新快照，不等待下一次轮询或依赖服务端再次改变签名。 */
function flushMonitorRefresh(): void {
  if (!state.pendingMonitorRefresh) return;
  state.pendingMonitorRefresh = false;
  if (!patchMonitorInPlace()) render();
}

/**
 * 局部增量更新任务监工页动态区域（状态徽章、执行摘要条、时间线、结果块），避免轮询时整页销毁重建 DOM
 * @returns 是否成功完成局部更新；若骨架不存在则返回 false 以回退全量 render()
 */
function patchMonitorInPlace(): boolean {
  const headBadgesEl = document.getElementById('monitor-detail-head-badges');
  const execStripEl = document.getElementById('monitor-exec-strip');
  const timelineEl = document.getElementById('monitor-timeline-list');
  const dynamicBodyEl = document.getElementById('monitor-detail-body-dynamic');
  if (!headBadgesEl || !timelineEl || !dynamicBodyEl) {
    return false;
  }

  const filteredJobs = getFilteredJobs();
  const selected = filteredJobs.find((j) => j.id === state.selectedJobId) || filteredJobs[0] || null;
  if (!selected || state.lastRenderedJobId !== selected.id) return false;

  // 全局筛选与队列标题共用分组信息，分组或条数改变时一起重建。
  if (!isConversationPane() && JSON.stringify(getProjectOptions()) !== state.lastProjectOptions) return false;
  let rebind = false;
  const metadata = renderJobMetadata(selected);
  if (metadata !== state.lastMetaDrawerHtml) {
    const drawer = document.getElementById('details-prompt');
    if (!drawer) return false;
    const promptTop = drawer.querySelector('[data-scroll-key]')?.scrollTop || 0;
    drawer.outerHTML = metadata;
    const prompt = document.querySelector('#details-prompt [data-scroll-key]');
    if (prompt) prompt.scrollTop = promptTop;
    state.lastMetaDrawerHtml = metadata;
    rebind = true;
  }
  if (isConversationPane()) {
    const switcher = renderPaneJobSwitcher(filteredJobs, selected, '清空本对话');
    if (switcher !== state.lastPaneSwitcherHtml) {
      const wrap = document.querySelector('.pane-switcher-wrap');
      if (!wrap) return false;
      // 两个抽屉互斥，只需恢复当前展开的列表位置。
      const drawerTop = wrap.querySelector('[data-scroll-key]')?.scrollTop || 0;
      wrap.outerHTML = switcher;
      const drawer = document.querySelector('.pane-switcher-wrap [data-scroll-key]');
      if (drawer) drawer.scrollTop = drawerTop;
      state.lastPaneSwitcherHtml = switcher;
      rebind = true;
    }
  }
  const statusStrip = renderStatusStrip();
  if (statusStrip !== state.lastStatusStripHtml) {
    const strip = document.querySelector('.status-strip-wrap');
    if (!strip) return false;
    // 保留展开状态条的滚动位置，避免窄侧栏轮询时跳回顶部
    const stripScrollTop = strip.querySelector('.status-strip')?.scrollTop || 0;
    strip.outerHTML = statusStrip;
    const nextStripList = document.querySelector('.status-strip-wrap .status-strip');
    if (nextStripList && stripScrollTop > 0) nextStripList.scrollTop = stripScrollTop;
    state.lastStatusStripHtml = statusStrip;
    rebind = true;
  }

  // 1. 更新顶栏运行中任务计数徽章
  const runningCount = filteredJobs.filter((j) => j.status === 'running').length;
  const navPillEl = document.getElementById('nav-running-count');
  if (navPillEl) {
    if (runningCount > 0) {
      navPillEl.textContent = String(runningCount);
      navPillEl.style.display = '';
    } else {
      navPillEl.style.display = 'none';
    }
  }

  // 2. 更新详情第一层徽章与第二层摘要条
  headBadgesEl.innerHTML = buildDetailHeadBadgesHtml(selected);
  if (execStripEl) {
    execStripEl.innerHTML = buildExecSummaryStripHtml(selected);
  }

  // 3. 仅当时间线内容发生变化时更新，并保留滚动条位置
  const nextTimelineHtml = buildTimelineHtml(selected);
  if (nextTimelineHtml !== state.lastTimelineHtml) {
    const prevTop = timelineEl.scrollTop;
    timelineEl.innerHTML = nextTimelineHtml;
    timelineEl.scrollTop = prevTop;
    state.lastTimelineHtml = nextTimelineHtml;
  }

  // 4. 仅当下方结果/文件/纠偏/返工区块变化时更新，且避免覆盖正在输入中的返工或纠偏框
  const nextDynamicHtml = buildMonitorDynamicBodyHtml(selected);
  const resumeEl = document.getElementById('in-resume') as HTMLTextAreaElement | null;
  const steerEl = document.getElementById('in-steer') as HTMLInputElement | null;
  const isTypingInlineAction = Boolean(
    (resumeEl && document.activeElement === resumeEl) ||
      (steerEl && document.activeElement === steerEl),
  );
  // 聚焦时保留原节点及光标，不更新已渲染的签名。失焦时直接使用最新数据补刷。
  state.pendingMonitorRefresh = isTypingInlineAction && nextDynamicHtml !== state.lastDynamicBodyHtml;
  if (nextDynamicHtml !== state.lastDynamicBodyHtml && !isTypingInlineAction) {
    const nestedScrolls = new Map<string, number>();
    dynamicBodyEl.querySelectorAll<HTMLElement>('[data-scroll-key]').forEach((el) => {
      const key = el.dataset.scrollKey;
      if (key) nestedScrolls.set(key, el.scrollTop);
    });
    dynamicBodyEl.innerHTML = nextDynamicHtml;
    dynamicBodyEl.querySelectorAll<HTMLElement>('[data-scroll-key]').forEach((el) => {
      const key = el.dataset.scrollKey;
      if (key && nestedScrolls.has(key)) el.scrollTop = nestedScrolls.get(key) || 0;
    });
    state.lastDynamicBodyHtml = nextDynamicHtml;
  }

  // 5. 全屏视图下按需局部刷新左侧任务队列项（保留滚动位置）
  const jobListEl = document.getElementById('monitor-job-list');
  if (jobListEl) {
    const nextListHtml = renderGroupedJobListHtml(filteredJobs, selected);
    if (nextListHtml !== state.lastJobListHtml) {
      const prevListTop = jobListEl.scrollTop;
      jobListEl.innerHTML = nextListHtml;
      jobListEl.scrollTop = prevListTop;
      state.lastJobListHtml = nextListHtml;
      bindJobListClickEvents();
    }
  }

  // 切换器、抽屉和状态条都含有独立的交互事件，替换后需重新绑定。
  if (rebind) bindEvents();
  else bindMonitorDetailActions(selected);
  return true;
}

/**
 * 渲染任务监工与验收标签页（右侧边栏严格按当前对话隔离；左侧全局视图默认展示全部并支持多文件夹项目分组筛选）
 * @returns 包含任务徽章和详情的监工页 HTML
 */
function renderMonitorView(): string {
  const inConvPane = isConversationPane();
  const projectOptions = inConvPane ? [] : getProjectOptions();
  // 先校验当前选中的分组是否仍存在，再计算 filteredJobs，避免清空分组后当次渲染闪现空列表
  if (!inConvPane && state.selectedProjectKey !== 'ALL' && !projectOptions.some((o) => o.key === state.selectedProjectKey)) {
    state.selectedProjectKey = 'ALL';
  }
  const filteredJobs = getFilteredJobs();
  const activeOption = projectOptions.find((o) => o.key === state.selectedProjectKey);

  const clearBtnLabel = inConvPane
    ? '清空本对话'
    : state.selectedProjectKey !== 'ALL'
      ? '清空所选分组'
      : '清空全部';

  const shortConvLabel =
    state.activeConversationTitle ||
    (state.activeConversationId ? `对话 ${state.activeConversationId.slice(0, 8)}` : '当前对话');

  const formatOptionLabel = (opt: ProjectOption): string => {
    const subHint =
      opt.subNames.length >= 2
        ? `（含 ${opt.subNames.slice(0, 3).join('、')}${opt.subNames.length > 3 ? ' 等' : ''}）`
        : '';
    return `${opt.name}${subHint}（${opt.count}）`;
  };

  const projectFilterHtml = inConvPane
    ? ''
    : `
      <div class="project-filter-bar">
        <select id="in-project-filter" title="按项目分组筛选任务队列">
          <option value="ALL" ${state.selectedProjectKey === 'ALL' ? 'selected' : ''}>全部任务（${state.jobs.length}）</option>
          ${projectOptions
            .map(
              (opt) =>
                `<option value="${esc(opt.key)}" ${state.selectedProjectKey === opt.key ? 'selected' : ''}>${esc(formatOptionLabel(opt))}</option>`,
            )
            .join('')}
        </select>
        <div class="project-path-hint" title="${esc(activeOption ? activeOption.cwds.join(' | ') : '显示所有对话与项目的全部任务记录')}">
          ${
            activeOption
              ? activeOption.subNames.length >= 2
                ? `已归并 ${activeOption.subNames.length} 个目录：${esc(activeOption.subNames.join('、'))}`
                : `目录：${esc(activeOption.path)}`
              : `全局视角 · 共 ${projectOptions.length} 个项目分组，${state.jobs.length} 条记录`
          }
        </div>
      </div>
    `;

  if (inConvPane && filteredJobs.length === 0) {
    return renderPaneEmptyOrUnboundCard(shortConvLabel);
  }

  if (state.jobs.length === 0) {
    return `
      <div class="card empty-state">
        暂无 Codex 任务记录。你可以在「指挥发单」里手动发起任务，或在对话中让 Antigravity 主模型派发任务。
      </div>
    `;
  }

  const selected =
    filteredJobs.find((j) => j.id === state.selectedJobId) || filteredJobs[0] || null;
  // 首包可能没有显式选中编号，后续提交与轮询要和实际显示的任务一致。
  if (selected && !state.selectedJobId) state.selectedJobId = selected.id;

  const emptyScopeListHint = inConvPane
    ? '当前对话下暂无任务记录。'
    : '该分组下暂无任务记录，可在上方切换至「全部任务」。';
  const emptyScopeDetailHint = inConvPane
    ? '当前对话还没有派发过 Codex 任务。你可以直接让主模型派单，或切到左侧全屏查看跨对话历史记录。'
    : '当前筛选的项目分组下还没有任务记录。你可以切换上方下拉框查看全部任务，或在「指挥发单」发起新任务。';

  const listHtml =
    filteredJobs.length > 0
      ? renderGroupedJobListHtml(filteredJobs, selected)
      : `<div class="empty-state">${emptyScopeListHint}</div>`;

  if (!selected) {
    return `
      <div class="monitor-layout">
        <div class="card">
          <div class="card-title">
            <span>任务队列（0/${state.jobs.length}）</span>
            <div class="btn-row">
              <button id="btn-refresh-jobs" type="button" class="btn">刷新</button>
              <button id="btn-clear-jobs" type="button" class="btn">${clearBtnLabel}</button>
            </div>
          </div>
          ${projectFilterHtml}
          <div class="job-list" data-scroll-key="job-list">${listHtml}</div>
        </div>
        <div class="card empty-state">
          ${emptyScopeDetailHint}
        </div>
      </div>
    `;
  }

  const mode = state.timelineVerbosity;
  const timelineHtml = buildTimelineHtml(selected);
  state.lastTimelineHtml = timelineHtml;
  const dynamicBodyHtml = buildMonitorDynamicBodyHtml(selected);
  state.lastDynamicBodyHtml = dynamicBodyHtml;
  state.lastJobListHtml = listHtml;

  // 用按下状态标识当前档位，便于键盘和读屏用户辨认。
  const modeButtons = (Object.keys(timelineModes) as TimelineVerbosity[]).map((value) =>
    `<button type="button" data-verbosity="${value}" aria-pressed="${mode === value}">${timelineModes[value]}</button>`
  ).join('');

  const showRollbackConfirm = state.confirmRollbackJobId === selected.id;
  const hasConflicts = showRollbackConfirm && state.rollbackConflicts.length > 0;

  const rollbackConfirmHtml = showRollbackConfirm
    ? `
      <div class="rollback-confirm-bar">
        <div>
          ${
            hasConflicts
              ? `<strong>检测到二次手工修改冲突：</strong>以下文件在 GPT 完成后被再次修改，直接回滚会覆盖这些新改动：<code>${esc(state.rollbackConflicts.join(', '))}</code>`
              : `<strong>确认回滚本次 GPT 改动？</strong>将按任务前无侵入 Git 快照精准还原本次触碰的 ${selected.changedFiles.length} 个文件（保留你任务前原本未提交的修改），并删除本次新建文件。`
          }
        </div>
        <div class="btn-row">
          <button id="btn-confirm-rollback" type="button" class="btn btn-danger" ${state.rollingBackJobId === selected.id ? 'disabled' : ''}>
            ${state.rollingBackJobId === selected.id ? '正在回滚...' : hasConflicts ? '仍要强制覆盖回滚' : '确认回滚'}
          </button>
          <button id="btn-cancel-rollback" type="button" class="btn">取消</button>
        </div>
      </div>
    `
    : '';

  const metaDrawerHtml = renderJobMetadata(selected);
  state.lastMetaDrawerHtml = metaDrawerHtml;
  state.lastPaneSwitcherHtml = inConvPane ? renderPaneJobSwitcher(filteredJobs, selected, clearBtnLabel) : '';
  state.lastProjectOptions = inConvPane ? '' : JSON.stringify(projectOptions);

  const detailCardHtml = `
      <div class="card pane-card monitor-pane">
        <div class="card-title monitor-detail-title">
          <span class="card-title-left"><span class="tabular">${esc(selected.id)}</span></span>
          <div id="monitor-detail-head-badges" class="btn-row">
            ${buildDetailHeadBadgesHtml(selected)}
          </div>
        </div>

        <div class="detail-scroll" data-scroll-key="detail-scroll">
        ${rollbackConfirmHtml}

        <div id="monitor-exec-strip" class="exec-summary-strip">
          ${buildExecSummaryStripHtml(selected)}
        </div>

        ${metaDrawerHtml}

        <div class="timeline-toolbar">
          <span>执行步骤时间线</span>
          <div role="group" aria-label="时间线详略">${modeButtons}</div>
        </div>
        <div id="monitor-timeline-list" class="timeline" data-scroll-key="timeline">${timelineHtml}</div>

        <div id="monitor-detail-body-dynamic">${dynamicBodyHtml}</div>
        </div>
      </div>
  `;

  // 会话右侧边栏：顶部紧凑分组切换条 + 全幅三层任务详情，最大化展示时间线与验收区
  if (inConvPane) {
    return `
      <div class="pane-monitor-wrap">
        ${state.lastPaneSwitcherHtml}
        ${detailCardHtml}
      </div>
    `;
  }

  return `
    <div class="monitor-layout">
      <div class="card pane-card monitor-pane">
        <div class="card-title">
          <span class="card-title-left">${renderIcon('activity')} 任务队列（${filteredJobs.length}${state.selectedProjectKey !== 'ALL' && filteredJobs.length !== state.jobs.length ? `/${state.jobs.length}` : ''}）</span>
          <div class="btn-row">
            <button id="btn-refresh-jobs" type="button" class="btn">刷新</button>
            <button id="btn-clear-jobs" type="button" class="btn">${clearBtnLabel}</button>
          </div>
        </div>
        ${projectFilterHtml}
        <div id="monitor-job-list" class="job-list" data-scroll-key="job-list">${listHtml}</div>
      </div>
      ${detailCardHtml}
    </div>
  `;
}

/**
 * 渲染单次任务生效的约束规则标签行（区分内联规则、路径参考与原生回退）
 * @param meta 任务规则元数据
 * @returns HTML 字符串
 */
function renderJobRulesBadges(meta?: RulesMeta | null): string {
  if (!meta) return '';
  const chips: string[] = [];
  for (const name of meta.inlineRules || []) {
    chips.push(`<span class="badge badge-muted" title="全文内联注入">规则: ${esc(name)}</span>`);
  }
  for (const name of meta.pathRules || []) {
    chips.push(`<span class="badge badge-muted" title="超出内联预算，已降级为只读路径">路径规则: ${esc(name)}</span>`);
  }
  if (meta.nativeFallbackEnabled) {
    chips.push(`<span class="badge badge-muted" title="已透传 project_doc_fallback_filenames">原生 GEMINI.md 回退</span>`);
  }
  if (meta.globalFallbackUsed) {
    chips.push(`<span class="badge badge-muted" title="未检测到 ~/.codex/AGENTS.md，已使用全局 GEMINI.md 兜底">全局 GEMINI.md 兜底</span>`);
  }
  if (chips.length === 0) return '';
  return `<div class="skill-chip-row" style="margin-bottom:8px;">${chips.join('')}</div>`;
}

/**
 * 渲染插件独立配置与环境诊断标签页（全屏：左右双卡各自独立滚动；会话侧栏：单列固定顶栏滚动）
 */
function renderSettingsView(): string {
  if (!state.config) {
    return `<div class="card empty-state">正在加载配置...</div>`;
  }
  const cfg = state.settingsForm;

  const settingsCardHtml = `
      <div class="card pane-card">
        <div class="card-title">
          <span class="card-title-left">${renderIcon('sliders')} 插件独立默认配置</span>
          <span class="badge badge-muted">不修改 ~/.codex/config.toml</span>
        </div>

        <div class="card-scroll" data-scroll-key="settings-form-scroll">
          <div class="form-section">
            <div class="section-label">${renderIcon('cpu', 'ico-sm')} 模型与推理</div>
            <div class="field-grid-2">
              <div class="field">
                <label for="cfg-model">默认 GPT 模型</label>
                <input id="cfg-model" type="text" list="codex-models-list" value="${esc(cfg.defaultModel)}" placeholder="${esc(state.codexProfile?.defaultModel || '例如 gpt-5.3-codex')}" />
                <div class="field-hint" title="留空继承本机：${esc(state.codexProfile?.defaultModel || '未配置')}">留空继承本机：${esc(state.codexProfile?.defaultModel || '未配置')}</div>
              </div>
              <div class="field">
                <label for="cfg-effort">默认思考强度</label>
                <select id="cfg-effort">
                  ${renderReasoningEffortOptions(
                    cfg.defaultReasoningEffort,
                    `继承本机 (${state.codexProfile?.reasoningEffort || '默认'})`,
                  )}
                </select>
                <div class="field-hint">留空继承本机：${esc(state.codexProfile?.reasoningEffort || '默认')}</div>
              </div>
            </div>
          </div>

          <div class="form-section">
            <div class="section-label">${renderIcon('shield', 'ico-sm')} 执行沙箱与超时策略</div>
            <div class="field-grid-3">
              <div class="field">
                <label for="cfg-sandbox">默认沙箱级别</label>
                <select id="cfg-sandbox">
                  <option value="workspace-write" ${cfg.defaultSandbox === 'workspace-write' ? 'selected' : ''}>workspace-write</option>
                  <option value="read-only" ${cfg.defaultSandbox === 'read-only' ? 'selected' : ''}>read-only</option>
                </select>
                <div class="field-hint">控制是否允许修改工作区文件</div>
              </div>
              <div class="field">
                <label for="cfg-timeout">默认超时秒数</label>
                <input id="cfg-timeout" type="number" min="30" max="1800" value="${esc(cfg.defaultTimeoutSec)}" />
                <div class="field-hint">允许范围 30–1800 秒</div>
              </div>
              <div class="field">
                <label for="cfg-sync-wait">同步等待秒数</label>
                <input id="cfg-sync-wait" type="number" min="0" max="150" step="any" value="${esc(cfg.defaultSyncWaitSec)}" />
                <div class="field-hint">可设为 0–150 秒。到时任务转入后台，设为 0 则立即返回。</div>
              </div>
              <div class="field">
                <label for="cfg-idle-timeout">静默卡死检测秒数</label>
                <input id="cfg-idle-timeout" type="number" min="0" max="1800" value="${esc(cfg.defaultIdleTimeoutSec)}" />
                <div class="field-hint">0 为关闭，建议 60–180 秒</div>
              </div>
            </div>
          </div>

          <div class="form-section">
            <div class="section-label">运行模式与提醒</div>
            <div class="toggle-grid">
              <label class="toggle-tile"><input id="cfg-hooks" type="checkbox" ${cfg.enableHooks ? 'checked' : ''} /><span>启用 Hook 任务提醒</span></label>
              <label class="toggle-tile"><input id="cfg-slim" type="checkbox" ${cfg.slimRuntime ? 'checked' : ''} /><span>精简模式（停用桌面 MCP、插件和记忆）</span></label>
              <label class="toggle-tile"><input id="cfg-ephemeral" type="checkbox" ${cfg.ephemeral ? 'checked' : ''} /><span>临时会话（不保存历史，无法续聊）</span></label>
            </div>
          </div>

          <div class="form-section">
            <div class="section-label">${renderIcon('folder', 'ico-sm')} 工作区与规则透传</div>
            <div class="field">
              <label for="cfg-cwd">默认工作目录（可选）</label>
              <input id="cfg-cwd" type="text" value="${esc(cfg.defaultCwd)}" placeholder="例如 D:\\projects\\workspace" />
              <div class="field-hint">用于发单面板快捷填充默认路径</div>
            </div>

            <div class="toggle-grid">
              <label class="toggle-tile"><input id="cfg-worktree" type="checkbox" ${cfg.defaultWorktree ? 'checked' : ''} /><span>默认开启 Git Worktree 隔离</span></label>
              <label class="toggle-tile"><input id="cfg-skip-git" type="checkbox" ${cfg.skipGitRepoCheck ? 'checked' : ''} /><span>默认允许非 Git 目录运行</span></label>
              <label class="toggle-tile"><input id="cfg-auto-rules" type="checkbox" ${cfg.autoInjectRules ? 'checked' : ''} /><span>默认自动透传 Antigravity 约束规则</span></label>
              <label class="toggle-tile"><input id="cfg-auto-cancel-stall" type="checkbox" ${cfg.autoCancelOnStall ? 'checked' : ''} /><span>静默超时时自动终止进程</span></label>
            </div>

            <div class="field">
              <label for="cfg-excluded-rules">排除透传的规则名单（可选）</label>
              <input id="cfg-excluded-rules" type="text" value="${esc(cfg.excludedRulesText)}" placeholder="例如 grill-me-rule, ui-chat-style" />
              <div class="field-hint">逗号分隔规则名，或在规则 frontmatter 中写 codex: false</div>
            </div>
          </div>

          ${renderStorageSettingsSection()}
        </div>

        <div class="card-footer">
          <div>
            ${
              state.settingsDirty
                ? `<span class="dirty-indicator"><span class="dirty-dot" aria-hidden="true"></span>存在未保存的修改</span>`
                : `<span class="brand-sub">所有配置保存在插件独立数据目录</span>`
            }
          </div>
          <button id="btn-save-config" type="button" class="btn btn-primary" ${state.savingConfig ? 'disabled' : ''}>
            ${state.savingConfig ? '保存中...' : '保存插件配置'}
          </button>
        </div>
      </div>
  `;

  const doctorCardHtml = `
      <div class="card pane-card doctor-card">
        <div class="card-title">
          <span class="card-title-left">${renderIcon('stethoscope')} 本机 codex-cli 只读诊断</span>
          <button id="btn-run-doctor" type="button" class="btn" ${state.doctorLoading ? 'disabled' : ''}>
            ${renderIcon('refresh', state.doctorLoading ? 'ico-sm ico-spin' : 'ico-sm')}
            ${state.doctorLoading ? '诊断中...' : '运行 codex doctor'}
          </button>
        </div>
        <div class="card-scroll" data-scroll-key="doctor-scroll">
        ${
          state.doctor
            ? `
          <div class="job-meta" style="margin-bottom:10px;display:flex;flex-wrap:wrap;gap:6px;align-items:center;flex-shrink:0;">
            <span class="badge ${state.doctor.installed ? 'badge-completed' : 'badge-failed'}">${state.doctor.installed ? '已安装' : '未检测到'}</span>
            <span class="badge badge-muted">版本 ${esc(state.doctor.version || '-')}</span>
            <span class="badge ${state.doctor.healthy ? 'badge-completed' : 'badge-warn'}">${state.doctor.healthy ? '状态正常' : '需要排查'}</span>
          </div>
          <div class="doctor-box" data-scroll-key="doctor-box-scroll">${esc(state.doctor.doctorOutput)}</div>
        `
            : `<div class="doctor-empty">
                ${renderIcon('stethoscope')}
                <div>点击右上角按钮检查本机 <code>codex-cli</code> 版本、登录状态与运行健康度。</div>
              </div>`
        }
        </div>
      </div>
  `;

  if (isConversationPane()) {
    return `
      <div class="pane-settings-scroll" data-scroll-key="pane-settings-scroll">
        ${settingsCardHtml}
        ${doctorCardHtml}
      </div>
    `;
  }

  return `
    <div class="settings-layout">
      ${settingsCardHtml}
      ${doctorCardHtml}
    </div>
  `;
}

/**
 * 渲染独立「插件数据存储目录」管理区块（查看当前生效路径、自定义切换、恢复默认与冲突确认）
 */
function renderStorageSettingsSection(): string {
  const info = state.storageInfo;
  const activeDir = info?.activeDataDir || '正在读取...';
  const defaultDir = info?.defaultDataDir || '';
  const locked = Boolean(info?.locked);
  const runningCount = Math.max(
    state.runningJobsCount,
    state.jobs.filter((j) => j.status === 'running').length,
  );
  const hasRunning = runningCount > 0;
  const controlsDisabled = locked || hasRunning || state.storageSwitching;
  const canReset = Boolean(info && (info.isCustom || info.configuredCustomDir || info.fallbackWarning));
  const statusBadge = locked
    ? `<span class="badge badge-warn">${info?.lockSource === 'cli' ? '启动参数锁定' : '环境变量锁定'}</span>`
    : info?.isCustom
      ? `<span class="badge badge-completed">自定义目录</span>`
      : `<span class="badge badge-muted">默认目录</span>`;

  const conflictHtml = state.storageConflict
    ? `
      <div class="storage-conflict-box">
        <div>
          <strong>检测到目标目录已存在历史数据</strong>（${esc(state.storageConflict.existingFiles.join('、') || 'config.json / jobs.json')}）：
          <code>${esc(state.storageConflict.targetDir)}</code>
        </div>
        <div class="storage-conflict-actions">
          <button id="btn-storage-conflict-switch" type="button" class="btn btn-primary" ${controlsDisabled ? 'disabled' : ''}>
            直接使用目标目录已有数据
          </button>
          <button id="btn-storage-conflict-overwrite" type="button" class="btn btn-danger" ${controlsDisabled ? 'disabled' : ''}>
            覆盖迁移（保留旧目录备份）
          </button>
          <button id="btn-storage-conflict-cancel" type="button" class="btn" ${state.storageSwitching ? 'disabled' : ''}>
            取消
          </button>
        </div>
      </div>
    `
    : '';

  return `
    <div class="form-section">
      <div class="section-label">${renderIcon('folder', 'ico-sm')} 插件数据存储目录</div>
      <div class="storage-meta-bar">
        ${statusBadge}
        <span class="brand-sub">MCP Server 与提醒 Hook 共享同一真源目录</span>
      </div>
      <div class="storage-path-box" title="${esc(activeDir)}">${esc(activeDir)}</div>
      ${
        defaultDir && defaultDir !== activeDir
          ? `<div class="field-hint" style="margin-bottom:8px;">默认目录：<code>${esc(defaultDir)}</code></div>`
          : ''
      }
      ${
        info?.fallbackWarning
          ? `<div class="warn-banner" style="margin-bottom:8px;">${esc(info.fallbackWarning)}</div>`
          : ''
      }
      ${
        locked
          ? `<div class="warn-banner" style="margin-bottom:8px;">${esc(info?.lockReason || '当前数据目录已由外部参数锁定，界面中不可修改。')}</div>`
          : ''
      }
      ${
        !locked && hasRunning
          ? `<div class="warn-banner" style="margin-bottom:8px;">当前有 ${runningCount} 个运行中的任务，请等待任务结束或先取消后再切换数据目录。</div>`
          : ''
      }
      <div class="field">
        <label for="cfg-storage-dir">自定义数据目录（绝对路径）</label>
        <input id="cfg-storage-dir" type="text" value="${esc(state.storageTargetInput)}" placeholder="${esc(defaultDir || '例如 D:\\codex-bridge-data')}" ${controlsDisabled ? 'disabled' : ''} />
        <div class="field-hint">重装或重启插件后会通过引导指针自动保持该目录；目录不存在时会自动创建。</div>
      </div>
      <div class="field">
        <label for="cfg-storage-mode">切换方式</label>
        <select id="cfg-storage-mode" ${controlsDisabled ? 'disabled' : ''}>
          <option value="migrate" ${state.storageMigrationMode === 'migrate' ? 'selected' : ''}>复制当前数据并切换（保留旧目录备份，推荐）</option>
          <option value="switch" ${state.storageMigrationMode === 'switch' ? 'selected' : ''}>直接使用目标目录已有数据 / 初始化空目录</option>
        </select>
      </div>
      <div class="storage-actions">
        <button id="btn-apply-storage-dir" type="button" class="btn btn-primary" ${controlsDisabled ? 'disabled' : ''}>
          ${state.storageSwitching ? '切换中...' : '应用目录切换'}
        </button>
        <button id="btn-reset-storage-dir" type="button" class="btn" ${controlsDisabled || !canReset ? 'disabled' : ''}>
          恢复默认目录
        </button>
      </div>
      ${conflictHtml}
    </div>
  `;
}

/**
 * 格式化用量窗口的重置倒计时文本
 * @param win 单个用量窗口
 * @returns 可读重置时间说明
 */
function formatResetHint(win: RateWindow | null): string {
  if (!win) return '暂无用量快照';
  if (win.isExpired) return '窗口已重置（待下次调用更新）';
  if (!win.resetsAt) return '重置时间未知';
  const diffMs = Date.parse(win.resetsAt) - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return '窗口即将重置';
  const totalMin = Math.ceil(diffMs / 60000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  const resetDate = new Date(win.resetsAt);
  const clock = `${String(resetDate.getMonth() + 1).padStart(2, '0')}-${String(resetDate.getDate()).padStart(2, '0')} ${resetDate.toTimeString().slice(0, 5)}`;
  if (days > 0) return `${days}天${hours}小时后重置 (${clock})`;
  if (hours > 0) return `${hours}小时${mins}分后重置 (${clock})`;
  return `${mins}分钟后重置 (${clock})`;
}

/**
 * 渲染单个用量窗口进度卡片（5 小时或 7 天周用量）
 * @param title 卡片标题
 * @param win 窗口数据
 * @param iconName 卡片标题图标名称
 * @returns HTML 字符串
 */
function renderUsageStatCard(
  title: string,
  win: RateWindow | null,
  iconName: 'clock' | 'calendar',
): string {
  if (!win) {
    return `
      <div class="stat-card">
        <div class="stat-head">
          <span class="stat-head-label">${renderIcon(iconName, 'ico-sm')} ${esc(title)}</span>
          <span class="badge badge-muted">无数据</span>
        </div>
        <div class="stat-value">--</div>
        <div class="stat-sub">完成一次 Codex 调用后自动更新</div>
      </div>
    `;
  }
  const displayPct = win.isExpired ? 0 : win.usedPercent;
  const levelClass = win.isExpired
    ? 'level-expired'
    : win.usedPercent >= 90
      ? 'level-danger'
      : win.usedPercent >= 75
        ? 'level-warn'
        : '';
  const badgeClass = win.isExpired
    ? 'badge-muted'
    : win.usedPercent >= 90
      ? 'badge-failed'
      : win.usedPercent >= 75
        ? 'badge-cancelled'
        : 'badge-completed';

  const sourceTag =
    state.codexProfile?.usage?.source === 'live'
      ? `云端实时 · ${formatShortTime(state.codexProfile.usage.updatedAt)}`
      : '本地快照';

  return `
    <div class="stat-card">
      <div class="stat-head">
        <span class="stat-head-label">${renderIcon(iconName, 'ico-sm')} ${esc(title)}</span>
        <span class="badge ${badgeClass}">${win.isExpired ? '已重置' : `已用 ${esc(win.usedPercent)}%`}</span>
      </div>
      <div class="usage-bar-track">
        <div class="usage-bar-fill ${levelClass}" style="width:${esc(displayPct)}%"></div>
      </div>
      <div class="stat-sub" title="${esc(formatResetHint(win))} · ${esc(sourceTag)}">${esc(formatResetHint(win))} · ${esc(sourceTag)}</div>
    </div>
  `;
}

/**
 * 渲染顶部 Codex 状态概览条（宽屏 4 列；窄屏/右侧边栏默认折叠为单行摘要条，点击可展开）
 */
function renderStatusStrip(): string {
  const profile = state.codexProfile;
  const pluginModel = state.config?.defaultModel || '';
  const cliModel = profile?.defaultModel || '';
  const effectiveModel = pluginModel || cliModel || '未配置';
  const pluginEffort = normalizeReasoningEffort(state.config?.defaultReasoningEffort);
  const effectiveEffort = pluginEffort || profile?.reasoningEffort || '';
  const modelOrigin = pluginModel || pluginEffort ? '插件覆盖' : cliModel ? 'config.toml' : '默认';
  const effort = effectiveEffort
    ? ` · 思考 ${effectiveEffort}${pluginEffort ? '（插件）' : ''}`
    : '';

  const account = profile?.account;
  const profileLoading = !profile;
  const userLabel = profileLoading
    ? '正在同步账号…'
    : account?.loggedIn
      ? account.email || account.name || '已登录'
      : '未登录';
  const planBadge = profileLoading
    ? '同步中'
    : account?.planType
      ? account.planType.toUpperCase()
      : account?.loggedIn
        ? '已登录'
        : '未登录';
  const accountBadgeCls = profileLoading
    ? 'badge-muted'
    : account?.loggedIn
      ? 'badge-completed'
      : 'badge-failed';
  const accountSub = profileLoading
    ? '正在读取本机 Codex 登录与配置信息'
    : account?.loggedIn
      ? `方式：${account.authMode || 'chatgpt'}${account.subscriptionUntil ? ` · 至 ${account.subscriptionUntil.slice(0, 10)}` : ''}`
      : '请在终端运行 codex login';

  const primaryWin = profile?.usage?.primary || null;
  const secondaryWin = profile?.usage?.secondary || null;
  const primaryText = primaryWin
    ? primaryWin.isExpired
      ? '已重置'
      : `${primaryWin.usedPercent}%`
    : profile?.usagePending
      ? '…'
      : '--';
  const secondaryText = secondaryWin
    ? secondaryWin.isExpired
      ? '已重置'
      : `${secondaryWin.usedPercent}%`
    : profile?.usagePending
      ? '…'
      : '--';

  return `
    <div class="status-strip-wrap ${state.statusStripExpanded ? 'expanded' : ''}">
      <button id="btn-toggle-status-strip" type="button" class="status-compact-bar" aria-expanded="${state.statusStripExpanded ? 'true' : 'false'}">
        <span class="status-compact-metrics">
          <span class="status-compact-item">${renderIcon('cpu', 'ico-sm')} <strong>${esc(effectiveModel)}</strong></span>
          <span class="status-compact-item">5h <strong>${esc(primaryText)}</strong></span>
          <span class="status-compact-item">7d <strong>${esc(secondaryText)}</strong></span>
        </span>
        <span class="status-compact-item">${state.statusStripExpanded ? '收起' : '详情'} ${renderIcon(state.statusStripExpanded ? 'chevronUp' : 'chevronDown', 'ico-sm')}</span>
      </button>

      <section class="status-strip">
        <div class="stat-card">
          <div class="stat-head">
            <span class="stat-head-label">${renderIcon('user', 'ico-sm')} Codex 账号</span>
            <span class="badge ${accountBadgeCls}">${esc(planBadge)}</span>
          </div>
          <div class="stat-value" title="${esc(userLabel)}">${esc(userLabel)}</div>
          <div class="stat-sub" title="${esc(accountSub)}">${esc(accountSub)}</div>
        </div>

        <div class="stat-card">
          <div class="stat-head">
            <span class="stat-head-label">${renderIcon('cpu', 'ico-sm')} 默认模型</span>
            <span class="badge badge-muted">${esc(modelOrigin)}</span>
          </div>
          <div class="stat-value" title="${esc(effectiveModel)}">${esc(effectiveModel)}</div>
          <div class="stat-sub">本机配置：${esc(cliModel || '未设置')}${esc(effort)}</div>
        </div>

        ${renderUsageStatCard('5 小时用量', primaryWin, 'clock')}
        ${renderUsageStatCard('7 天周用量', secondaryWin, 'calendar')}
      </section>
    </div>
  `;
}

/**
 * 全量渲染应用界面并绑定事件监听（渲染前后自动保存并恢复滚动位置与折叠状态，避免轮询导致日志跳回顶部）
 */
function render(): void {
  const root = document.getElementById('root');
  if (!root) return;

  // 渲染前快照当前所有可滚动容器位置与指令折叠状态
  const prevWindowScrollY = window.scrollY;
  const prevShellScroll = root.querySelector('.app-shell')?.scrollTop || 0;
  const scrollSnapshot = new Map<string, number>();
  root.querySelectorAll<HTMLElement>('[data-scroll-key]').forEach((el) => {
    const key = el.dataset.scrollKey;
    if (key) scrollSnapshot.set(key, el.scrollTop);
  });
  const prevDetails = document.getElementById('details-prompt') as HTMLDetailsElement | null;
  if (prevDetails) {
    state.promptDetailsOpen = prevDetails.open;
  }

  const sameTab = state.lastRenderedTab === state.activeTab;
  // 计算当前监工页实际展示的任务 ID，避免首次 selectedJobId 为空时被误判为切换任务导致滚动条重置
  const visibleJobs = state.activeTab === 'monitor' ? getFilteredJobs() : [];
  const effectiveJobId =
    state.activeTab === 'monitor'
      ? visibleJobs.find((j) => j.id === state.selectedJobId)?.id || visibleJobs[0]?.id || ''
      : state.selectedJobId;
  const sameJob = sameTab && state.lastRenderedJobId === effectiveJobId;

  const runningCount = getFilteredJobs().filter((j) => j.status === 'running').length;
  const contentHtml =
    state.activeTab === 'dispatch'
      ? renderDispatchView()
      : state.activeTab === 'monitor'
        ? renderMonitorView()
        : renderSettingsView();

  const modelsDatalist = (state.codexProfile?.availableModels || [])
    .map((m) => `<option value="${esc(m)}"></option>`)
    .join('');

  const surfaceMode = isConversationPane() ? 'pane' : 'global';

  // 全量渲染已经包含最新结果，旧输入框移除时不应再触发失焦补刷。
  state.pendingMonitorRefresh = false;
  state.lastStatusStripHtml = renderStatusStrip();
  root.innerHTML = `
    <div class="app-shell ${state.activeTab === 'monitor' ? 'is-monitor' : ''}" data-surface="${surfaceMode}">
      <header class="topbar">
        <div class="brand">
          <span class="brand-mark">${renderIcon('terminal')}</span>
          <div>
            <div class="brand-title">Codex 指挥台</div>
            <div class="brand-sub">Antigravity × 本地 codex-cli 协同工作台</div>
          </div>
        </div>
        <div class="topbar-actions">
          <button id="btn-refresh-usage" type="button" class="icon-btn" ${state.usageRefreshing ? 'disabled' : ''} title="向云端实时拉取最新 5h 与 7 天周用量（多人共用账号推荐）">
            ${renderIcon('refresh', state.usageRefreshing ? 'ico-sm ico-spin' : 'ico-sm')}
            <span>${state.usageRefreshing ? '同步中...' : '刷新用量'}</span>
          </button>
          <nav class="nav-tabs" aria-label="指挥台视图切换">
            <button type="button" class="nav-tab ${state.activeTab === 'dispatch' ? 'active' : ''}" data-tab="dispatch">${renderIcon('send', 'ico-sm')} 指挥发单</button>
            <button type="button" class="nav-tab ${state.activeTab === 'monitor' ? 'active' : ''}" data-tab="monitor">
              ${renderIcon('activity', 'ico-sm')} 任务监工 <span id="nav-running-count" class="pill-count" style="${runningCount > 0 ? '' : 'display:none;'}">${runningCount}</span>
            </button>
            <button type="button" class="nav-tab ${state.activeTab === 'settings' ? 'active' : ''}" data-tab="settings">${renderIcon('sliders', 'ico-sm')} 配置与诊断</button>
          </nav>
        </div>
      </header>
      ${state.lastStatusStripHtml}
      <main>${contentHtml}</main>
      <datalist id="codex-models-list">${modelsDatalist}</datalist>
    </div>
  `;

  syncToastDom();
  bindEvents();

  // 渲染后恢复滚动条位置：同一任务仅数据更新时恢复全部容器，切换任务时仅保留队列列表滚动位置
  if (sameTab) {
    root.querySelectorAll<HTMLElement>('[data-scroll-key]').forEach((el) => {
      const key = el.dataset.scrollKey;
      if (!key || !scrollSnapshot.has(key)) return;
      if (sameJob || key === 'job-list') {
        el.scrollTop = scrollSnapshot.get(key) || 0;
      }
    });
    if (sameJob) {
      const shell = root.querySelector('.app-shell');
      if (shell) shell.scrollTop = prevShellScroll;
      window.scrollTo(0, prevWindowScrollY);
    }
  }

  state.lastRenderedTab = state.activeTab;
  state.lastRenderedJobId = effectiveJobId;
}

/**
 * 为当前 DOM 绑定交互事件，并将表单输入同步到对应的会话草稿
 */
function bindEvents(): void {
  const refreshUsageBtn = document.getElementById('btn-refresh-usage');
  if (refreshUsageBtn) {
    refreshUsageBtn.onclick = () => void refreshLiveUsage(false);
  }

  const toggleStatusStripBtn = document.getElementById('btn-toggle-status-strip');
  if (toggleStatusStripBtn) {
    toggleStatusStripBtn.onclick = () => {
      state.statusStripExpanded = !state.statusStripExpanded;
      render();
    };
  }

  const togglePaneAdvancedBtn = document.getElementById('btn-toggle-pane-advanced');
  if (togglePaneAdvancedBtn) {
    togglePaneAdvancedBtn.onclick = () => {
      state.paneAdvancedOpen = !state.paneAdvancedOpen;
      render();
    };
  }

  const togglePaneJobsBtn = document.getElementById('btn-toggle-pane-jobs');
  if (togglePaneJobsBtn) {
    togglePaneJobsBtn.onclick = () => {
      state.paneJobListExpanded = !state.paneJobListExpanded;
      if (state.paneJobListExpanded) state.paneScopeDrawerOpen = false;
      render();
    };
  }

  const toggleScopeDrawerBtn = document.getElementById('btn-toggle-scope-drawer');
  if (toggleScopeDrawerBtn) {
    toggleScopeDrawerBtn.onclick = () => {
      state.paneScopeDrawerOpen = !state.paneScopeDrawerOpen;
      if (state.paneScopeDrawerOpen) state.paneJobListExpanded = false;
      render();
    };
  }

  document.querySelectorAll<HTMLButtonElement>('[data-claim-job]').forEach((btn) => {
    btn.onclick = () => void claimUnboundJob(btn.dataset.claimJob || '');
  });

  document.querySelectorAll<HTMLButtonElement>('[data-delete-unbound-job]').forEach((btn) => {
    btn.onclick = () => void deleteUnboundJob(btn.dataset.deleteUnboundJob || '');
  });

  const clearUnboundBtn = document.getElementById('btn-clear-unbound');
  if (clearUnboundBtn) {
    clearUnboundBtn.onclick = () => void clearFinishedUnboundJobs();
  }

  document.querySelectorAll<HTMLButtonElement>('[data-attach-conv]').forEach((btn) => {
    btn.onclick = () =>
      void attachToConversation(btn.dataset.attachConv || '', btn.dataset.attachTitle || '');
  });

  // 在详情区委托点击时间线详略、单条展开与大文本展开，尽量走局部更新避免整页重建。
  const monitor = document.querySelector<HTMLElement>('.monitor-pane .detail-scroll');
  if (monitor) monitor.onclick = (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>(
      '[data-verbosity], [data-event-key], [data-expand-text]',
    );
    if (!button) return;
    const { verbosity, eventKey, expandText } = button.dataset;
    if (verbosity) {
      state.timelineVerbosity = verbosity as TimelineVerbosity;
      // 同步按钮按下态，避免整页重绘
      monitor.querySelectorAll<HTMLButtonElement>('[data-verbosity]').forEach((b) => {
        b.setAttribute('aria-pressed', String(b.dataset.verbosity === verbosity));
      });
      if (!patchMonitorInPlace()) render();
      return;
    }
    if (eventKey) {
      const keys = state.expandedTimelineKeys;
      if (!keys.delete(eventKey)) keys.add(eventKey);
      if (!patchMonitorInPlace()) render();
      return;
    }
    if (expandText) {
      if (!state.expandedTextBlocks.delete(expandText)) {
        state.expandedTextBlocks.add(expandText);
      }
      // 指令折叠块在动态体外部，展开/收起 prompt 时回退 render()，其余走局部更新
      if (expandText.endsWith(':prompt') || !patchMonitorInPlace()) {
        render();
      }
    }
  };

  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.onclick = () => {
      state.activeTab = (btn.dataset.tab as TabKey) || 'dispatch';
      render();
      ensureSupplementalDataLoaded();
    };
  });

  document.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
    btn.onclick = () => applyPreset(btn.dataset.preset || '');
  });

  const bindInput = (id: string, onChange: (val: string) => void) => {
    const el = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
    if (el) {
      el.oninput = () => onChange(el.value);
      el.onchange = () => onChange(el.value);
    }
  };
  const bindCheckbox = (id: string, onChange: (checked: boolean) => void) => {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (el) el.onchange = () => onChange(el.checked);
  };

  // 保留本次渲染的表单引用，旧节点在切换时触发的 change 不能改写新会话。
  const form = state.dispatchForm;
  const cwdInputEl = document.getElementById('in-cwd') as HTMLInputElement | null;
  if (cwdInputEl) {
    cwdInputEl.oninput = () => (form.cwd = cwdInputEl.value);
    cwdInputEl.onchange = () => {
      form.cwd = cwdInputEl.value;
      // 手动变更项目目录后按需异步补拉对应项目的技能列表
      if (state.activeTab === 'dispatch') {
        ensureSupplementalDataLoaded();
      }
    };
  }
  bindInput('in-prompt', (v) => (form.prompt = v));
  bindInput('in-model', (v) => (form.model = v));
  bindInput('in-effort', (v) => {
    form.reasoningEffort = normalizeReasoningEffort(v);
  });
  bindInput('in-sandbox', (v) => {
    form.sandbox = v === 'read-only' ? 'read-only' : 'workspace-write';
  });
  bindInput('in-timeout', (v) => (form.timeoutSec = Number(v) || 300));
  bindInput('in-review-mode', (v) => {
    form.reviewMode = (v as 'uncommitted' | 'base' | 'commit') || 'uncommitted';
    render();
  });
  bindInput('in-base-branch', (v) => (form.baseBranch = v));
  bindInput('in-commit-sha', (v) => (form.commitSha = v));
  bindInput('in-skill-picker', (v) => (form.skillInput = v));
  bindCheckbox('in-worktree', (c) => (form.worktree = c));
  bindCheckbox('in-skip-git', (c) => (form.skipGitRepoCheck = c));

  const skillInputEl = document.getElementById('in-skill-picker') as HTMLInputElement | null;
  const skillDropdownEl = document.getElementById('skill-dropdown') as HTMLDivElement | null;
  if (skillInputEl && skillDropdownEl) {
    let activeIdx = -1;
    let currentFiltered: SkillSummary[] = [];

    /**
     * 局部渲染受控技能下拉列表，严格贴合输入框宽度避免原生 datalist 撑破侧边栏
     */
    const updateSkillDropdown = (show: boolean) => {
      if (!show) {
        skillDropdownEl.classList.add('hidden');
        activeIdx = -1;
        return;
      }

      const keyword = skillInputEl.value.trim().replace(/^[/\$]+/, '').toLowerCase();
      const selectedSet = new Set(form.skills.map((s) => s.toLowerCase()));
      currentFiltered = (state.availableSkills || [])
        .filter((s) => !selectedSet.has(s.name.toLowerCase()))
        .filter((s) => {
          if (!keyword) return true;
          return (
            s.name.toLowerCase().includes(keyword) ||
            (s.description || '').toLowerCase().includes(keyword)
          );
        })
        .slice(0, 40);

      // 若输入框下方空间不足 230px，自动向上弹出避免被视口底部裁切
      const rect = skillInputEl.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      skillDropdownEl.classList.toggle('open-up', spaceBelow < 230 && rect.top > spaceBelow);

      if (currentFiltered.length === 0) {
        skillDropdownEl.innerHTML = `<div class="skill-dropdown-empty">${
          keyword ? '无匹配技能，可直接点击「添加技能」手动录入' : '暂无更多可选技能'
        }</div>`;
      } else {
        if (activeIdx >= currentFiltered.length) activeIdx = 0;
        skillDropdownEl.innerHTML = currentFiltered
          .map(
            (s, idx) => `
            <button type="button" class="skill-option ${idx === activeIdx ? 'active' : ''}" data-skill-pick="${esc(s.name)}" title="${esc(s.description || s.name)}">
              <span class="skill-option-head">
                <span class="skill-option-name">${esc(s.name)}</span>
                <span class="skill-option-scope">${s.scope === 'project' ? '项目' : '全局'}</span>
              </span>
              ${s.description ? `<span class="skill-option-desc">${esc(s.description)}</span>` : ''}
            </button>`,
          )
          .join('');
      }
      skillDropdownEl.classList.remove('hidden');
    };

    // 使用 mousedown 抢在 blur 关闭面板前选中技能
    skillDropdownEl.onmousedown = (ev) => {
      const target = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-skill-pick]');
      if (!target) return;
      ev.preventDefault();
      const picked = target.dataset.skillPick || '';
      if (picked) {
        addSkillToForm(picked);
      }
    };

    skillInputEl.onfocus = () => updateSkillDropdown(true);
    skillInputEl.oninput = () => {
      form.skillInput = skillInputEl.value;
      activeIdx = 0;
      updateSkillDropdown(true);
    };
    skillInputEl.onblur = () => {
      updateSkillDropdown(false);
    };
    skillInputEl.onkeydown = (ev) => {
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        if (skillDropdownEl.classList.contains('hidden')) {
          activeIdx = 0;
          updateSkillDropdown(true);
        } else if (currentFiltered.length > 0) {
          activeIdx = (activeIdx + 1) % currentFiltered.length;
          updateSkillDropdown(true);
        }
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        if (currentFiltered.length > 0) {
          activeIdx = (activeIdx - 1 + currentFiltered.length) % currentFiltered.length;
          updateSkillDropdown(true);
        }
      } else if (ev.key === 'Escape') {
        updateSkillDropdown(false);
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        if (!skillDropdownEl.classList.contains('hidden') && activeIdx >= 0 && currentFiltered[activeIdx]) {
          addSkillToForm(currentFiltered[activeIdx].name);
        } else {
          addSkillToForm(skillInputEl.value);
        }
      }
    };
  }
  const addSkillBtn = document.getElementById('btn-add-skill');
  if (addSkillBtn) {
    addSkillBtn.onclick = () => addSkillToForm(form.skillInput);
  }
  document.querySelectorAll<HTMLButtonElement>('[data-remove-skill]').forEach((btn) => {
    btn.onclick = () => removeSkillFromForm(btn.dataset.removeSkill || '');
  });

  const submitBtn = document.getElementById('btn-submit-task');
  if (submitBtn) submitBtn.onclick = () => void submitManualTask();

  const projectFilterEl = document.getElementById('in-project-filter') as HTMLSelectElement | null;
  if (projectFilterEl) {
    projectFilterEl.onchange = () => {
      state.selectedProjectKey = projectFilterEl.value || 'ALL';
      state.scopeMode = state.selectedProjectKey === 'ALL' ? 'all' : 'project';
      state.confirmRollbackJobId = '';
      state.rollbackConflicts = [];
      const visible = getFilteredJobs();
      state.selectedJobId = visible[0]?.id || '';
      render();
    };
  }

  bindJobListClickEvents();

  const refreshBtn = document.getElementById('btn-refresh-jobs');
  if (refreshBtn) refreshBtn.onclick = () => void refreshDashboardState(true);

  const clearBtn = document.getElementById('btn-clear-jobs');
  if (clearBtn) clearBtn.onclick = () => void clearFinishedJobs();

  const filteredJobs = getFilteredJobs();
  const selectedJob = filteredJobs.find((j) => j.id === state.selectedJobId) || filteredJobs[0];
  if (selectedJob) {
    const promptDetailsEl = document.getElementById('details-prompt') as HTMLDetailsElement | null;
    if (promptDetailsEl) {
      promptDetailsEl.ontoggle = () => {
        state.promptDetailsOpen = promptDetailsEl.open;
      };
    }

    const confirmRollbackBtn = document.getElementById('btn-confirm-rollback');
    if (confirmRollbackBtn) {
      confirmRollbackBtn.onclick = () => {
        const force = state.rollbackConflicts.length > 0;
        void rollbackJobAction(selectedJob, force);
      };
    }

    const cancelRollbackBtn = document.getElementById('btn-cancel-rollback');
    if (cancelRollbackBtn) {
      cancelRollbackBtn.onclick = () => {
        state.confirmRollbackJobId = '';
        state.rollbackConflicts = [];
        render();
      };
    }

    bindMonitorDetailActions(selectedJob);
  }

  // 空值回到默认等待时间，零秒表示立即返回，不能按空值处理。
  bindInput('cfg-sync-wait', (value) => {
    const seconds = value.trim() ? Number(value) : 90;
    state.settingsForm.defaultSyncWaitSec = Number.isFinite(seconds)
      ? Math.min(150, Math.max(0, seconds)) : 90;
    state.settingsDirty = true;
  });
  // 统一标记未保存的开关，避免轮询覆盖编辑中的表单。
  for (const [id, field] of [['cfg-hooks', 'enableHooks'], ['cfg-slim', 'slimRuntime'], ['cfg-ephemeral', 'ephemeral']] as const) {
    bindCheckbox(id, (checked) => {
      state.settingsForm[field] = checked;
      state.settingsDirty = true;
    });
  }
  bindInput('cfg-model', (v) => {
    state.settingsForm.defaultModel = v;
    state.settingsDirty = true;
  });
  bindInput('cfg-effort', (v) => {
    state.settingsForm.defaultReasoningEffort = normalizeReasoningEffort(v);
    state.settingsDirty = true;
  });
  bindInput('cfg-sandbox', (v) => {
    state.settingsForm.defaultSandbox = v === 'read-only' ? 'read-only' : 'workspace-write';
    state.settingsDirty = true;
  });
  bindInput('cfg-timeout', (v) => {
    state.settingsForm.defaultTimeoutSec = Number(v) || 300;
    state.settingsDirty = true;
  });
  bindInput('cfg-idle-timeout', (v) => {
    const trimmed = v.trim();
    if (!trimmed) {
      // 清空输入框时暂回落默认 90，避免 Number('') === 0 意外关闭静默检测
      state.settingsForm.defaultIdleTimeoutSec = 90;
      state.settingsDirty = true;
      return;
    }
    const parsed = Number(trimmed);
    state.settingsForm.defaultIdleTimeoutSec = Number.isFinite(parsed) && parsed >= 0 ? parsed : 90;
    state.settingsDirty = true;
  });
  bindInput('cfg-cwd', (v) => {
    state.settingsForm.defaultCwd = v;
    state.settingsDirty = true;
  });
  bindCheckbox('cfg-worktree', (c) => {
    state.settingsForm.defaultWorktree = c;
    state.settingsDirty = true;
  });
  bindCheckbox('cfg-skip-git', (c) => {
    state.settingsForm.skipGitRepoCheck = c;
    state.settingsDirty = true;
  });
  bindCheckbox('cfg-auto-rules', (c) => {
    state.settingsForm.autoInjectRules = c;
    state.settingsDirty = true;
  });
  bindCheckbox('cfg-auto-cancel-stall', (c) => {
    state.settingsForm.autoCancelOnStall = c;
    state.settingsDirty = true;
  });
  bindInput('cfg-excluded-rules', (v) => {
    state.settingsForm.excludedRulesText = v;
    state.settingsDirty = true;
  });

  const saveCfgBtn = document.getElementById('btn-save-config');
  if (saveCfgBtn) saveCfgBtn.onclick = () => void saveSettingsFromDom();

  bindInput('cfg-storage-dir', (v) => {
    state.storageTargetInput = v;
    state.storageTargetInitialized = true;
    if (state.storageConflict) {
      state.storageConflict = null;
      // 同步移除旧冲突卡片 DOM，既避免误点旧路径按钮又不打断输入框焦点
      document.querySelector('.storage-conflict-box')?.remove();
    }
  });
  bindInput('cfg-storage-mode', (v) => {
    state.storageMigrationMode = v === 'switch' ? 'switch' : 'migrate';
  });
  const applyStorageBtn = document.getElementById('btn-apply-storage-dir');
  if (applyStorageBtn) {
    applyStorageBtn.onclick = () => void applyStorageDirChange({ reset: false });
  }
  const resetStorageBtn = document.getElementById('btn-reset-storage-dir');
  if (resetStorageBtn) {
    resetStorageBtn.onclick = () => void applyStorageDirChange({ reset: true });
  }
  const conflictSwitchBtn = document.getElementById('btn-storage-conflict-switch');
  if (conflictSwitchBtn && state.storageConflict) {
    const conflict = state.storageConflict;
    conflictSwitchBtn.onclick = () =>
      void applyStorageDirChange({
        reset: conflict.reset,
        targetDir: conflict.targetDir,
        mode: 'switch',
        overwrite: false,
      });
  }
  const conflictOverwriteBtn = document.getElementById('btn-storage-conflict-overwrite');
  if (conflictOverwriteBtn && state.storageConflict) {
    const conflict = state.storageConflict;
    conflictOverwriteBtn.onclick = () =>
      void applyStorageDirChange({
        reset: conflict.reset,
        targetDir: conflict.targetDir,
        mode: 'migrate',
        overwrite: true,
      });
  }
  const conflictCancelBtn = document.getElementById('btn-storage-conflict-cancel');
  if (conflictCancelBtn) {
    conflictCancelBtn.onclick = () => {
      state.storageConflict = null;
      render();
    };
  }

  const doctorBtn = document.getElementById('btn-run-doctor');
  if (doctorBtn) doctorBtn.onclick = () => void runDoctorCheck();
}

/**
 * 绑定左侧任务队列列表项的点击切换事件（支持全量渲染与局部更新后复用）
 */
function bindJobListClickEvents(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-job-id]').forEach((btn) => {
    btn.onclick = () => {
      const clickedId = btn.dataset.jobId || '';
      state.selectedJobId = clickedId;
      // 侧栏迷你列表点选后自动收起，释放垂直空间给任务详情
      if (isConversationPane()) {
        state.paneJobListExpanded = false;
      }
      // 只要用户主动点击了非最新运行中任务，就记录手动锁定状态避免常规轮询打断查看
      const latestRunning = getFilteredJobs().find((j) => j.status === 'running');
      state.userLockedSelection = Boolean(clickedId && (!latestRunning || latestRunning.id !== clickedId));
      state.confirmRollbackJobId = '';
      state.rollbackConflicts = [];
      const clickedJob = state.jobs.find((j) => j.id === clickedId);
      render();
      // 若切到摘要态历史任务，立刻以轻量模式补拉该任务的完整详情（不重拉技能与档案）
      if (clickedJob?.isSummary) {
        void refreshDashboardState(true, { detailOnly: true });
      }
    };
  });
}

/**
 * 绑定任务详情局部动态区域内的交互按钮（终止、回滚、纠偏、返工、分叉、链路跳转、结构化视图切换与打开文件）
 * @param selectedJob 当前选中的任务
 */
function bindMonitorDetailActions(selectedJob: JobItem): void {
  const cancelBtn = document.getElementById('btn-cancel-job');
  if (cancelBtn) cancelBtn.onclick = () => void cancelRunningJob(selectedJob.id);

  const rollbackBtn = document.getElementById('btn-rollback-job');
  if (rollbackBtn) {
    rollbackBtn.onclick = () => {
      state.confirmRollbackJobId = selectedJob.id;
      state.rollbackConflicts = [];
      render();
    };
  }

  // 输入值独立于模板签名，避免每次打字都触发结果区替换并打断按钮点击。
  const draft = jobDraft(selectedJob);
  const steerEl = document.getElementById('in-steer') as HTMLInputElement | null;
  if (steerEl) {
    if (steerEl.value !== draft.steerInput) steerEl.value = draft.steerInput;
    steerEl.oninput = steerEl.onchange = () => (draft.steerInput = steerEl.value);
    steerEl.onblur = flushMonitorRefresh;
    steerEl.onkeydown = (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        void submitSteerTask(selectedJob);
      }
    };
  }

  const steerBtn = document.getElementById('btn-steer-job') as HTMLButtonElement | null;
  if (steerBtn) {
    // 聚焦时动态区暂缓重建，但按钮和回车入口必须立即服从最新轮次状态。
    const ready = canSteerJob(selectedJob);
    steerBtn.disabled = !ready || state.steeringJobId === selectedJob.id;
    const hint = document.getElementById('steer-readiness');
    if (hint) hint.textContent = ready ? 'app-server 活跃轮次' : '轮次初始化中';
    steerBtn.onclick = () => void submitSteerTask(selectedJob);
  }

  const resumeEl = document.getElementById('in-resume') as HTMLTextAreaElement | null;
  if (resumeEl) {
    if (resumeEl.value !== draft.resumeInput) resumeEl.value = draft.resumeInput;
    resumeEl.oninput = resumeEl.onchange = () => (draft.resumeInput = resumeEl.value);
    resumeEl.onblur = flushMonitorRefresh;
  }

  const resumeBtn = document.getElementById('btn-resume-job');
  if (resumeBtn) resumeBtn.onclick = () => void submitResumeTask(selectedJob);

  const forkBtn = document.getElementById('btn-fork-job');
  if (forkBtn) forkBtn.onclick = () => void submitForkTask(selectedJob);

  const sendReviewBtn = document.getElementById('btn-send-main-review');
  if (sendReviewBtn) sendReviewBtn.onclick = () => void sendToMainAgentForReview(selectedJob);

  document.querySelectorAll<HTMLButtonElement>('[data-jump-parent-thread]').forEach((btn) => {
    btn.onclick = () => void jumpToParentJob(selectedJob);
  });

  document.querySelectorAll<HTMLButtonElement>('[data-structured-mode]').forEach((btn) => {
    btn.onclick = () => {
      const mode = btn.dataset.structuredMode;
      const jobId = btn.dataset.structuredJob || selectedJob.id;
      if (mode === 'raw') {
        state.structuredRawModes.add(jobId);
      } else {
        state.structuredRawModes.delete(jobId);
      }
      if (!patchMonitorInPlace()) render();
    };
  });

  document.querySelectorAll<HTMLButtonElement>('[data-open-file]').forEach((btn) => {
    btn.onclick = () => void openChangedFile(btn.dataset.openFile || '', selectedJob.cwd);
  });
}

/**
 * 同步宿主主题与 CSS 变量（未提供显式主题时按系统偏好兜底，避免首屏闪烁）
 */
function syncHostTheme(ctx: ReturnType<App['getHostContext']>): void {
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
  } else if (!document.documentElement.dataset.theme) {
    const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    applyDocumentTheme(prefersDark ? 'dark' : 'light');
  }
  if (ctx?.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

/**
 * 初始化 MCP App 连接、生命周期回调与后台轮询器
 */
async function bootstrap(): Promise<void> {
  let receivedInitialToolResult = false;
  let pendingExplicitJobId = '';
  let resolveInitialWait: (() => void) | null = null;

  // 在 connect 之前注册所有处理器，确保不错过初始工具结果与主题推送
  app.ontoolresult = (result) => {
    const sc = (
      result as {
        structuredContent?: {
          focusTab?: TabKey;
          selectedJobId?: string;
          explicitJobSelection?: boolean;
          activeProjectCwd?: string;
          activeConversationId?: string;
          activeConversationTitle?: string;
          availableSkills?: SkillSummary[];
          skillsLoaded?: boolean;
          config?: PluginConfig;
          storageInfo?: StorageInfo;
          runningJobsCount?: number;
          jobs?: JobItem[];
          paneScopeMeta?: PaneScopeMeta;
          codexProfile?: CodexProfile;
        };
      }
    ).structuredContent;
    // 先清理旧会话，再用首包（包括空数组）建立基线，首轮轮询才能识别新增任务。
    if (sc?.activeConversationId) {
      bindConversationScope(sc.activeConversationId, sc.activeConversationTitle || '');
      pendingExplicitJobId = '';
    }
    if (sc?.codexProfile) {
      state.codexProfile = sc.codexProfile;
      state.lastProfileFetchAt = Date.now();
    }
    if (sc?.paneScopeMeta) {
      state.paneScopeMeta = sc.paneScopeMeta;
    }
    if (sc?.storageInfo) {
      applyStorageInfo(sc.storageInfo);
    }
    if (typeof sc?.runningJobsCount === 'number') {
      state.runningJobsCount = sc.runningJobsCount;
    }
    if (Array.isArray(sc?.availableSkills)) {
      state.availableSkills = sc.availableSkills;
      state.skillsLoaded = true;
      state.skillsLoadedCwd = getEffectiveSkillsCwd();
    } else if (sc?.skillsLoaded === false) {
      state.skillsLoaded = false;
      state.skillsLoadedCwd = '';
    }
    if (sc?.activeProjectCwd) {
      syncDefaultProjectFilter(sc.activeProjectCwd);
    }
    if (Array.isArray(sc?.jobs)) {
      state.jobs = sc.jobs;
      state.knownConversationJobIds = new Set(sc.jobs.map((item) => item.id));
      state.hasInitializedJobSet = true;
    }
    const explicitJob = sc?.explicitJobSelection === true && Boolean(sc?.selectedJobId);
    const matchedExplicitJob = explicitJob
      ? state.jobs.find((j) => j.id === sc.selectedJobId)
      : null;
    if (!sc?.activeConversationId && explicitJob && !matchedExplicitJob?.conversationId) {
      // 仅当调用方显式指定 jobId 且该任务本身无归属对话时，才绑定到当前侧边栏
      if (isConversationPane()) {
        addBoundJobId(sc.selectedJobId!);
        state.scopeMode = 'conversation';
      } else {
        pendingExplicitJobId = sc.selectedJobId!;
      }
    }
    if (sc?.config) {
      const firstLoad = !state.config;
      state.config = sc.config;
      syncDispatchDefaults(sc.config, firstLoad);
      syncSettingsForm(sc.config, false);
      receivedInitialToolResult = true;
      if (resolveInitialWait) {
        const wake = resolveInitialWait;
        resolveInitialWait = null;
        wake();
      }
    }
    if (sc?.selectedJobId && (sc?.activeConversationId || explicitJob || !isConversationPane())) {
      state.selectedJobId = sc.selectedJobId;
      state.userLockedSelection = false;
      state.confirmRollbackJobId = '';
      state.rollbackConflicts = [];
    }
    if (sc?.focusTab) state.activeTab = sc.focusTab;
    // 清空旧数据指纹，确保显式推送新任务后下一轮轮询不被误判为未变化
    state.lastDashboardSignature = '';
    render();
    // 首包只带核心态，首帧落地后在后台异步补拉技能、用量与选中任务详情
    ensureSupplementalDataLoaded();
  };

  app.onhostcontextchanged = (ctx) => {
    syncHostTheme(ctx);
  };

  // 仅同步主题变量，保留 template.html 内联首帧骨架直到连接完成并拿到首包核心态，避免闪烁空表单
  syncHostTheme(undefined);

  await app.connect();
  state.appConnected = true;
  syncHostTheme(app.getHostContext());
  const caps = app.getHostCapabilities();
  state.canSendMessage = Boolean((caps as { message?: unknown } | undefined)?.message);
  if (state.canSendMessage) {
    // 对话右侧边栏默认即刻锁定当前对话隔离，空参数打开时绝不暴露其他对话历史
    state.scopeMode = 'conversation';
    // 若 connect 之前 ontoolresult 显式带入无 conversationId 的任务，此处补绑避免时序漏绑
    if (!state.activeConversationId && pendingExplicitJobId) {
      const target = state.jobs.find((j) => j.id === pendingExplicitJobId);
      if (!target?.conversationId) {
        addBoundJobId(pendingExplicitJobId);
      }
      pendingExplicitJobId = '';
    }
    if (!state.activeConversationId) {
      ensurePaneConversationId();
    }
  } else {
    // 左侧全屏全局视图不属于任何项目，默认展示全部任务
    state.scopeMode = 'all';
    state.selectedProjectKey = 'ALL';
  }

  // 仅右侧边栏短暂让步等待宿主异步推送 ontoolresult（最多 50ms，到达即唤醒）；全屏总窗口直接发起极速核心态拉取
  if (!receivedInitialToolResult && state.canSendMessage) {
    await new Promise<void>((resolve) => {
      const timer = window.setTimeout(() => {
        resolveInitialWait = null;
        resolve();
      }, 50);
      resolveInitialWait = () => {
        window.clearTimeout(timer);
        resolve();
      };
    });
  }

  if (!receivedInitialToolResult) {
    await refreshDashboardState(false, { coreBoot: true });
  } else {
    render();
    ensureSupplementalDataLoaded();
  }

  // 延后 2 秒再静默同步云端实时用量，避免与侧边栏首屏渲染争抢 CPU/IO
  window.setTimeout(() => {
    if (!document.hidden) {
      void refreshLiveUsage(true);
    }
  }, 2000);

  // 自适应串行轮询：页面不可见时彻底暂停；仅依据当前视角任务决定 2.5 秒或 6 秒间隔
  const scheduleNextPoll = () => {
    if (state.pollTimer) {
      window.clearTimeout(state.pollTimer);
      state.pollTimer = undefined;
    }
    if (document.hidden) return;
    const hasRunning = getFilteredJobs().some((j) => j.status === 'running');
    const delayMs = hasRunning ? 2500 : 6000;
    state.pollTimer = window.setTimeout(async () => {
      if (document.hidden) return;
      const activeTag = document.activeElement?.tagName || '';
      // 行内草稿已按任务隔离，聚焦期间仍要感知轮次就绪、终态和新任务。
      const inline = document.activeElement?.matches('#in-steer, #in-resume');
      if (inline || !['INPUT', 'TEXTAREA', 'SELECT'].includes(activeTag)) {
        await refreshDashboardState();
      }
      scheduleNextPoll();
    }, delayMs);
  };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (state.pollTimer) {
        window.clearTimeout(state.pollTimer);
        state.pollTimer = undefined;
      }
    } else {
      void refreshDashboardState().finally(() => scheduleNextPoll());
    }
  });

  scheduleNextPoll();
}

void bootstrap();
