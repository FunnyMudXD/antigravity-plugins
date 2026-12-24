import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';

/** 持久化保留的历史任务最大条数 */
const MAX_STORED_JOBS = 50;

/** 单个任务保留的结构化时间线事件最大条数 */
const MAX_EVENTS_PER_JOB = 80;

/** 将传入的任务编号去空、去重，返回保持请求顺序的编号列表。 */
function cleanJobIds(jobIds) {
  return [...new Set(jobIds.map((id) => String(id || '').trim()).filter(Boolean))];
}

/**
 * 归一化项目工作区路径，用于跨平台（特别是 Windows 大小写与斜杠差异）的可靠比对
 * @param {string} cwd 原始目录路径
 * @returns {string} 归一化后的比对键
 */
export function normalizeProjectPath(cwd) {
  const raw = String(cwd || '').trim();
  if (!raw) return '';
  const unified = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? unified.toLowerCase() : unified;
}

/**
 * 为启动互斥与写入占用生成同一个目录键，合并相对路径、目录链接和 Windows 路径别名。
 * @param {string} cwd 待写入的工作目录
 * @returns {string} 规范化的真实路径，无法解析链接时使用绝对路径
 */
export function normalizeWritePath(cwd) {
  const raw = String(cwd || '').trim();
  if (!raw) return '';
  const absolute = path.resolve(raw);
  try {
    return normalizeProjectPath(fs.realpathSync.native(absolute)) || '/';
  } catch {
    // 目录尚未创建或无权解析时，仍需合并路径中的 . 和 ..。
    return normalizeProjectPath(absolute) || '/';
  }
}

/**
 * 任务状态与历史记录仓库（内存保存活跃子进程引用，磁盘持久化历史摘要）
 */
export class JobStore {
  // 执行器只转交固定的创建参数，通过异步上下文隔离并发请求的分组信息。
  #metadata = new AsyncLocalStorage();

  /** 按任务分别保留退出中的写入占用，避免同目录多个写进程互相释放。 */
  #exitingWrites = new Map();

  /** 长连接只能按轮次控制，不能把共享子进程交给单个任务终止。 */
  #turnControls = new Map();

  /** 联合等待期间钉住全部已命中任务（含先完成任务），避免历史裁剪导致误报缺失。 */
  #pinnedJobs = new Map();

  /** 启动时固定未隔离写任务的真实目录键，避免运行期间目录链接切换导致冲突检查漂移。 */
  #writePathKeys = new Map();

  /**
   * 在本次派发范围内传递分组和阶段，返回启动函数的执行结果。
   * @param {object} metadata 当前任务的分组与阶段
   * @param {Function} start 调用执行器的函数
   */
  withJobMetadata(metadata, start) {
    return this.#metadata.run(metadata, start);
  }

  /**
   * @param {string} dataDir 插件持久化数据目录
   */
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'jobs.json');
    /** @type {Map<string, object>} 任务数据表 */
    this.jobs = new Map();
    /** @type {Map<string, import('node:child_process').ChildProcess>} 运行中子进程句柄 */
    this.processes = new Map();
    /** @type {Map<string, Set<() => void>>} 等待任务结束的长连接唤醒回调集合 */
    this.waiters = new Map();
    this.#loadFromDisk();
  }

  /**
   * 补齐历史或新创建任务对象缺失的扩展字段，保证旧版 jobs.json 平滑向后兼容
   * @param {object} item 原始任务对象
   * @returns {object} 补齐字段后的任务对象
   */
  #normalizeJobFields(item) {
    const fallbackTs = item.updatedAt || item.createdAt || new Date().toISOString();
    const idleTimeout = Number(item.idleTimeoutSec);
    return {
      ...item,
      engine: item.engine === 'app-server' ? 'app-server' : 'exec',
      engineFallback: item.engineFallback === true,
      turnId: String(item.turnId || ''),
      parentThreadId: String(item.parentThreadId || ''),
      parentJobId: String(item.parentJobId || '').trim(),
      groupId: String(item.groupId || '').trim().slice(0, 80),
      phase: String(item.phase || '').trim().slice(0, 60),
      slimRuntime: item.slimRuntime === true,
      slimFallback: item.slimFallback === true,
      ephemeral: item.ephemeral === true,
      handoffToBackground: item.handoffToBackground === true,
      ackedStatus: typeof item.ackedStatus === 'string' ? item.ackedStatus : '',
      ackedStallCount: Number.isSafeInteger(item.ackedStallCount) && item.ackedStallCount >= 0
        ? item.ackedStallCount : 0,
      idleTimeoutSec: Number.isFinite(idleTimeout) && idleTimeout >= 0 ? idleTimeout : 90,
      lastEventAt: item.lastEventAt || fallbackTs,
      stalled: Boolean(item.stalled),
      stallCount: Number.isFinite(Number(item.stallCount)) ? Number(item.stallCount) : 0,
      schemaPreset: String(item.schemaPreset || ''),
      structuredResult: item.structuredResult ?? null,
      schemaError: String(item.schemaError || ''),
      noChangesWarning: Boolean(item.noChangesWarning),
    };
  }

  /**
   * 恢复磁盘任务，迁移旧版终态的已读标记，并将重启中断的任务标为失败。
   */
  #loadFromDisk() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const list = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!Array.isArray(list)) return;
      let migrated = false;
      for (const rawItem of list) {
        if (!rawItem || !rawItem.id) continue;
        const item = this.#normalizeJobFields(rawItem);
        if (!Object.hasOwn(rawItem, 'engine')) migrated = true;
        // 必须检查原始字段，显式空字符串代表新版未读任务，重启中断也应保留提醒。
        if (!Object.hasOwn(rawItem, 'ackedStatus') && ['completed', 'failed'].includes(item.status)) {
          item.ackedStatus = item.status;
          migrated = true;
        } else if (item.status === 'running') {
          migrated = true;
          item.status = 'failed';
          item.stalled = false;
          item.error = item.error || 'MCP Server 重启导致该任务中断';
          item.finishedAt = item.finishedAt || new Date().toISOString();
        }
        this.jobs.set(item.id, item);
      }
      // Hook 直接读取磁盘，完整加载后一次写回，避免它看到迁移前的记录。
      if (migrated) this.#persist();
    } catch {
      // 历史文件损坏时静默忽略，避免阻塞服务启动
    }
  }

  /**
   * 将当前任务列表持久化到磁盘，按创建时间倒序裁剪至上限
   */
  #persist() {
    // 不同实例各用独立的同目录临时文件，避免并发写入互相截断。
    const tempPath = `${this.filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const sorted = this.listJobs().slice(0, MAX_STORED_JOBS);
      // 终态先落盘再唤醒等待者。磁盘仍限 50 条，内存要保留正在交付的结果。
      const keepIds = new Set(sorted.map((item) => item.id));
      for (const [id, job] of this.jobs.entries()) {
        if (!keepIds.has(id) && job.status !== 'running' && !this.waiters.has(id) && !this.#pinnedJobs.has(id)) {
          this.jobs.delete(id);
          this.#writePathKeys.delete(id);
        }
      }
      fs.writeFileSync(tempPath, JSON.stringify(sorted, null, 2), 'utf8');
      // Windows 上直接替换已有目标，遇短暂文件占用时有限重试，绝不先删除旧快照。
      for (let attempt = 0; ; attempt++) {
        try {
          fs.renameSync(tempPath, this.filePath);
          break;
        } catch (err) {
          if (process.platform !== 'win32' || attempt >= 2 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
      }
    } catch {
      // 磁盘写入失败不应中断主任务执行
      try { fs.unlinkSync(tempPath); } catch { /* 临时文件可能尚未创建。 */ }
    }
  }

  /**
   * 创建一条新任务记录
   * @param {object} params 任务初始信息
   * @returns {object} 新创建的任务对象
   */
  createJob(params) {
    const metadata = this.#metadata.getStore();
    const id = `job_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();
    const parsedIdle = Number(params.idleTimeoutSec);
    const job = {
      id,
      groupId: String(params.groupId ?? metadata?.groupId ?? '').trim().slice(0, 80),
      phase: String(params.phase ?? metadata?.phase ?? '').trim().slice(0, 60),
      kind: params.kind || 'exec',
      engine: params.engine === 'app-server' ? 'app-server' : 'exec',
      engineFallback: params.engineFallback === true,
      turnId: params.turnId || '',
      parentThreadId: params.parentThreadId || '',
      parentJobId: params.parentJobId || '',
      source: params.source || 'model',
      status: 'running',
      prompt: params.prompt || '',
      cwd: params.cwd || '',
      presetId: params.presetId || '',
      model: params.model || '',
      sandbox: params.sandbox || 'workspace-write',
      worktree: Boolean(params.worktree),
      conversationId: String(params.conversationId || '').trim(),
      conversationTitle: String(params.conversationTitle || '').trim().slice(0, 80),
      projectName: String(params.projectName || '').trim().slice(0, 120),
      skills: Array.isArray(params.skills) ? params.skills.filter(Boolean) : [],
      missingSkills: Array.isArray(params.missingSkills) ? params.missingSkills.filter(Boolean) : [],
      rulesMeta: params.rulesMeta || null,
      addDirs: Array.isArray(params.addDirs) ? params.addDirs.filter(Boolean) : [],
      checkpoint: params.checkpoint || null,
      rolledBack: false,
      rolledBackAt: '',
      threadId: params.threadId || '',
      idleTimeoutSec: Number.isFinite(parsedIdle) && parsedIdle >= 0 ? parsedIdle : 90,
      lastEventAt: now,
      stalled: false,
      stallCount: 0,
      slimRuntime: params.slimRuntime === true,
      slimFallback: params.slimFallback === true,
      ephemeral: params.ephemeral === true,
      handoffToBackground: false,
      ackedStatus: '',
      ackedStallCount: 0,
      schemaPreset: String(params.schemaPreset || '').trim(),
      structuredResult: null,
      schemaError: '',
      noChangesWarning: false,
      createdAt: now,
      updatedAt: now,
      finishedAt: '',
      exitCode: null,
      lastMessage: '',
      error: '',
      changedFiles: [],
      gitDiffStat: '',
      commandsRun: [],
      events: [
        {
          ts: now,
          type: 'lifecycle',
          title: '任务已启动',
          detail: `模式: ${params.kind || 'exec'} | 沙箱: ${params.sandbox || 'workspace-write'}`,
        },
        ...(Array.isArray(params.missingSkills) && params.missingSkills.length > 0
          ? [
              {
                ts: now,
                type: 'error',
                title: '部分指定技能未找到（已忽略）',
                detail: params.missingSkills.join(', '),
              },
            ]
          : []),
        ...(Array.isArray(params.rulesMeta?.missingRules) && params.rulesMeta.missingRules.length > 0
          ? [
              {
                ts: now,
                type: 'error',
                title: '部分指定约束规则未找到（已忽略）',
                detail: params.rulesMeta.missingRules.join(', '),
              },
            ]
          : []),
      ],
    };
    this.jobs.set(id, job);
    // 长连接持有实际工作树路径，旧版 exec 的 cwd 仍指向原仓库，不能误锁主目录。
    if (job.sandbox === 'workspace-write' && (!job.worktree || job.engine === 'app-server') && job.cwd) {
      this.#writePathKeys.set(id, normalizeWritePath(job.cwd));
    }
    this.#persist();
    return this.getJob(id);
  }

  /**
   * 记录运行模式变化，不刷新心跳，以免交接后台时误清停滞告警。
   * @param {string} jobId 任务编号
   * @param {object} flags 回退或同步转后台标记
   * @returns {object|null} 最新任务快照
   */
  updateRuntimeFlags(jobId, flags) {
    const job = this.jobs.get(jobId);
    if (job?.status === 'running') {
      if (flags.slimFallback) {
        job.slimFallback = true;
        job.slimRuntime = false;
      }
      if (flags.handoffToBackground) job.handoffToBackground = true;
      this.#persist();
    }
    return this.getJob(jobId);
  }

  /**
   * 确认详情中已读的终态或当前停滞次数，保留后续新告警的通知机会。
   * @param {string} jobId 任务编号
   * @returns {object|null} 确认后的任务快照，任务不存在时返回空值
   */
  ackJobNotifications(jobId) {
    return this.ackJobsNotifications([jobId])[0] ?? null;
  }

  /**
   * 批量确认本轮已读的终态和停滞，所有变化只写入一次磁盘。
   * @param {string[]} jobIds 本次读取的任务编号
   * @returns {object[]} 已确认的任务快照，忽略不存在的编号
   */
  ackJobsNotifications(jobIds) {
    const ids = cleanJobIds(jobIds);
    let changed = false;
    for (const id of ids) {
      const job = this.jobs.get(id);
      if (!job) continue;
      const status = job.stalled && job.status === 'running' ? 'stalled' : job.status;
      if (!['completed', 'failed', 'stalled'].includes(status) ||
          (job.ackedStatus === status && job.ackedStallCount === job.stallCount)) continue;
      job.ackedStatus = status;
      job.ackedStallCount = job.stallCount;
      changed = true;
    }
    // 等待者可能刚刚注销，先取确认后的快照，避免持久化裁剪掉本次要交付的旧任务。
    const jobs = ids.map((id) => this.getJob(id)).filter(Boolean);
    if (changed) this.#persist();
    return jobs;
  }

  /**
   * 绑定任务对应的运行中子进程，用于后续取消操作
   * @param {string} jobId 任务 ID
   * @param {import('node:child_process').ChildProcess} child 子进程对象
   */
  attachProcess(jobId, child) {
    this.processes.set(jobId, child);
  }

  /** 为指定任务编号注册本轮的纠偏和中断回调，仅保存在内存中。 */
  attachTurn(jobId, control) {
    this.#turnControls.set(jobId, control);
  }

  /** 根据任务编号返回仍有效的轮次控制句柄。 */
  getTurnControl(jobId) {
    return this.#turnControls.get(jobId);
  }

  /**
   * 解除任务与子进程的绑定
   * @param {string} jobId 任务 ID
   */
  detachProcess(jobId) {
    this.processes.delete(jobId);
  }

  /**
   * 刷新运行中任务的最近活动心跳时间，并在任务重新活跃时清除停滞标记
   * @param {string} jobId 任务 ID
   */
  touchActivity(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    const now = new Date().toISOString();
    job.lastEventAt = now;
    job.updatedAt = now;
    if (job.stalled) {
      job.stalled = false;
      // 恢复输出后立即撤销磁盘上的旧告警，避免 Hook 持续提醒。
      this.#persist();
    }
  }

  /**
   * 标记运行中任务进入静默停滞状态，记录警告事件并立即唤醒阻塞中的 waitForJob
   * @param {string} jobId 任务 ID
   * @param {number} idleSec 已连续静默的秒数
   * @param {string} [lastEventSummary] 最近一条有效事件摘要
   * @returns {object|null} 更新后的任务快照
   */
  markStalled(jobId, idleSec, lastEventSummary = '') {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'running') return null;
    const safeIdle = Math.max(0, Math.round(Number(idleSec) || 0));
    job.stalled = true;
    job.stallCount = (Number(job.stallCount) || 0) + 1;
    const detail = lastEventSummary
      ? `已连续 ${safeIdle} 秒未收到新输出，最近事件：${lastEventSummary}`
      : `已连续 ${safeIdle} 秒未收到新输出，请评估是否继续等待或终止任务`;
    this.appendEvent(jobId, {
      type: 'stall',
      title: '任务疑似停滞',
      detail,
    });
    this.#persist();
    // 立刻唤醒长等待，使主模型及时获知停滞信号
    this.#notifyWaiters(jobId);
    return this.getJob(jobId);
  }

  /**
   * 向任务追加一条结构化时间线事件，并更新时间戳
   * @param {string} jobId 任务 ID
   * @param {object} event 事件对象 { type, title, detail }
   */
  appendEvent(jobId, event) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    const now = new Date().toISOString();
    const type = event.type || 'info';
    job.events.push({
      ts: now,
      type,
      title: String(event.title || '').slice(0, 120),
      detail: String(event.detail || '').slice(0, 400),
    });
    if (job.events.length > MAX_EVENTS_PER_JOB) {
      job.events = job.events.slice(-MAX_EVENTS_PER_JOB);
    }
    job.updatedAt = now;
    // 非 stall 告警事件均视为子进程活跃心跳，同步刷新 lastEventAt 并复位 stalled 状态
    if (type !== 'stall') {
      this.touchActivity(jobId);
    }
    // 控制操作及降级告警需要立即可审计，不能依赖下一条消息或正常退出。
    if (type === 'steer' || type === 'warning') this.#persist();
  }

  /**
   * 更新任务的可变字段（如 threadId、changedFiles、commandsRun、lastMessage）
   * @param {string} jobId 任务 ID
   * @param {object} patch 更新内容
   */
  updateJob(jobId, patch) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    if (patch.threadId) job.threadId = patch.threadId;
    if (patch.turnId) job.turnId = patch.turnId;
    if (patch.lastMessage !== undefined) job.lastMessage = patch.lastMessage;
    if (patch.error !== undefined) job.error = patch.error;
    if (Array.isArray(patch.changedFiles)) {
      const merged = new Set([...job.changedFiles, ...patch.changedFiles]);
      job.changedFiles = Array.from(merged);
    }
    if (Array.isArray(patch.commandsRun)) {
      const merged = new Set([...job.commandsRun, ...patch.commandsRun]);
      job.commandsRun = Array.from(merged);
    }
    this.touchActivity(jobId);
    // 后台任务的会话标识需要立即可见，流式文本仍在收尾时统一落盘。
    if (patch.turnId || patch.threadId) this.#persist();
  }

  /**
   * 将任务标记为终态（completed / failed / cancelled）并落盘
   * @param {string} jobId 任务 ID
   * @param {'completed'|'failed'|'cancelled'} status 终态
   * @param {object} details 附加结果信息
   * @returns {object|null} 更新后的任务快照
   */
  finishJob(jobId, status, details = {}) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    // 进程关闭回调可能晚于取消操作，不能覆盖已经落盘的终态和取消原因。
    if (job.status !== 'running') {
      return this.getJob(jobId);
    }
    const now = new Date().toISOString();
    job.status = status;
    job.stalled = false;
    job.finishedAt = now;
    job.updatedAt = now;
    if (details.exitCode !== undefined) job.exitCode = details.exitCode;
    if (details.threadId) job.threadId = details.threadId;
    if (details.lastMessage !== undefined) job.lastMessage = details.lastMessage;
    if (details.error !== undefined) job.error = details.error;
    if (details.structuredResult !== undefined) job.structuredResult = details.structuredResult;
    if (details.schemaError !== undefined) job.schemaError = details.schemaError;
    if (details.noChangesWarning !== undefined) {
      job.noChangesWarning = Boolean(details.noChangesWarning);
    }
    if (Array.isArray(details.changedFiles)) {
      job.changedFiles = Array.from(new Set([...job.changedFiles, ...details.changedFiles]));
    }
    if (details.gitDiffStat !== undefined) {
      job.gitDiffStat = details.gitDiffStat;
    }
    if (details.postFileMtimes && job.checkpoint) {
      job.checkpoint.postFileMtimes = details.postFileMtimes;
    }
    if (details.rollbackBlocked) job.rollbackBlocked = details.rollbackBlocked;
    this.appendEvent(jobId, {
      type: 'lifecycle',
      title:
        status === 'completed'
          ? '任务执行完成'
          : status === 'cancelled'
            ? '任务已被取消'
            : '任务执行失败',
      detail: details.error || `退出码: ${job.exitCode ?? '-'}`,
    });
    this.detachProcess(jobId);
    this.#turnControls.delete(jobId);
    this.#writePathKeys.delete(jobId);
    this.#persist();
    this.#notifyWaiters(jobId);
    return this.getJob(jobId);
  }

  /**
   * 唤醒所有正在长等待指定任务结束的调用方
   * @param {string} jobId 任务 ID
   */
  #notifyWaiters(jobId) {
    const set = this.waiters.get(jobId);
    if (!set) return;
    // 各等待者自行注销，整组等待遇到停滞时仍需接收后续终态。
    for (const wake of set) {
      try {
        wake();
      } catch {
        // 忽略单个回调异常
      }
    }
  }

  /**
   * 等待一批任务发生新变化或全部结束，始终返回完整目标快照与计数。
   * @param {string[]} jobIds 目标任务编号
   * @param {number} waitSec 最长等待秒数，零表示立即读取
   * @param {'any'|'all'} waitMode 任一新终态或新停滞唤醒，或等待全部终态
   * @param {boolean} acknowledge 是否在生成最终快照时一并确认通知，默认仅读取
   * @returns {Promise<object>} 任务、状态汇总、缺失编号和超时标记
   */
  async waitForJobs(jobIds, waitSec = 0, waitMode = 'any', acknowledge = false) {
    const ids = cleanJobIds(jobIds);
    const seconds = Math.max(0, Math.min(180, Number(waitSec) || 0));
    // 固定本轮仍在运行的任务及停滞次数，避免上轮已读事件反复唤醒。
    const active = ids.map((id) => this.jobs.get(id))
      .filter((job) => job?.status === 'running')
      .map((job) => ({ job, baseline: job.stallCount }));
    // 钉住本轮所有已命中的目标（包括开始时已完结的任务），防止等待期间历史裁剪导致误报缺失。
    const pinned = seconds > 0 && active.length ? ids.filter((id) => this.jobs.has(id)) : [];
    for (const id of pinned) {
      this.#pinnedJobs.set(id, (this.#pinnedJobs.get(id) || 0) + 1);
    }
    let timedOut = false;
    if (seconds > 0 && active.length) {
      let timer, wake;
      try {
        timedOut = await new Promise((resolve, reject) => {
          /** 仅在本轮等待条件满足时结束，异常交由外层统一清理。 */
          wake = () => {
            try {
              const ready = waitMode === 'all'
                ? active.every(({ job }) => job.status !== 'running')
                : active.some(({ job, baseline }) => job.status !== 'running' ||
                    (job.stalled && job.stallCount > baseline));
              if (ready) resolve(false);
            } catch (err) {
              reject(err);
            }
          };
          for (const { job } of active) {
            if (!this.waiters.has(job.id)) this.waiters.set(job.id, new Set());
            this.waiters.get(job.id).add(wake);
          }
          timer = setTimeout(() => resolve(true), seconds * 1000);
        });
      } finally {
        clearTimeout(timer);
        // 只删除本次注册的回调，保留同一任务上的其他并发等待者。
        for (const { job } of active) {
          const set = this.waiters.get(job.id);
          set?.delete(wake);
          if (set?.size === 0) this.waiters.delete(job.id);
        }
        // 在同步生成快照与 ACK 之前解除钉住，使超出 50 条的旧任务可在 ACK 落盘后正常淘汰。
        for (const id of pinned) {
          const next = (this.#pinnedJobs.get(id) || 1) - 1;
          if (next <= 0) this.#pinnedJobs.delete(id);
          else this.#pinnedJobs.set(id, next);
        }
      }
    }
    // 确认与汇总之间不再异步切换，明细、缺失编号和统计均以同一批快照为准。
    const jobs = acknowledge
      ? this.ackJobsNotifications(ids)
      : ids.map((id) => this.getJob(id)).filter(Boolean);
    const found = new Set(jobs.map((job) => job.id));
    const missingJobIds = ids.filter((id) => !found.has(id));
    const summary = { total: 0, running: 0, completed: 0, failed: 0, cancelled: 0, stalled: 0 };
    for (const job of jobs) {
      summary.total++;
      summary[job.status]++;
      if (job.status === 'running' && job.stalled) summary.stalled++;
    }
    return { jobs, summary, missingJobIds, waitMode, timedOut };
  }

  /**
   * 阻塞等待指定任务结束或达到最大等待秒数（避免主模型高频空轮询消耗 Token）
   * @param {string} jobId 任务 ID
   * @param {number} waitSec 最大等待秒数（0 表示立即返回）
   * @returns {Promise<object|null>} 任务快照
   */
  waitForJob(jobId, waitSec = 0) {
    const current = this.getJob(jobId);
    const clampedSec = Math.max(0, Math.min(180, Number(waitSec) || 0));
    if (!current || current.status !== 'running' || clampedSec <= 0) {
      return Promise.resolve(current);
    }

    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const set = this.waiters.get(jobId);
        if (set) {
          set.delete(finish);
          if (set.size === 0) this.waiters.delete(jobId);
        }
        resolve(this.getJob(jobId));
      };

      const timer = setTimeout(finish, clampedSec * 1000);
      if (!this.waiters.has(jobId)) {
        this.waiters.set(jobId, new Set());
      }
      this.waiters.get(jobId).add(finish);
    });
  }

  /**
   * 保留已请求取消但尚未退出的写进程占用，独立于任务终态和历史记录的生命周期。
   * @param {object} job 正在取消的任务
   * @param {import('node:child_process').ChildProcess} child 仍在运行的子进程
   */
  #holdWriteUntilExit(job, child) {
    if (job.sandbox !== 'workspace-write' || job.worktree === true) return;
    const key = this.#writePathKeys.get(job.id) ?? normalizeWritePath(job.cwd);
    this.#exitingWrites.set(job.id, { key, job });

    /** 进程确已退出或兜底超时时，移除本任务的占用和两个事件监听器。 */
    const release = () => {
      clearTimeout(timer);
      child.off?.('exit', onExit);
      child.off?.('close', onExit);
      this.#exitingWrites.delete(job.id);
    };
    /** 仅凭事件名不能确认进程已退出，需检查退出码或终止信号。 */
    const onExit = () => {
      if (child.exitCode != null || child.signalCode != null) release();
    };
    // 异常句柄可能永远不发出退出事件，兜底计时器不应延长服务生命周期。
    const timer = setTimeout(release, 10_000);
    timer.unref();
    child.on?.('exit', onExit);
    child.on?.('close', onExit);
  }

  /**
   * 共享进程按轮次软中断，独立进程沿用同步终止逻辑。
   * @param {string} jobId 任务 ID
   * @param {'cancelled'|'failed'} status 单任务沿用取消状态，批量终止按失败回报
   * @returns {object|Promise<object>} 取消结果，软中断需要等待确认
   */
  cancelJob(jobId, status = 'cancelled') {
    const job = this.jobs.get(jobId);
    if (!job) {
      return { cancelled: false, job: null, message: `未找到任务 ${jobId}` };
    }
    if (job.status !== 'running') {
      return {
        cancelled: false,
        job: this.getJob(jobId),
        message: `任务当前状态为 ${job.status}，无需取消`,
      };
    }

    const control = this.#turnControls.get(jobId);
    if (control) return control.cancel(status);
    const child = this.processes.get(jobId);
    if (child?.pid && child.exitCode == null && child.signalCode == null) {
      // 必须先监听再发信号，防止错过快速退出；任务状态仍按原契约立即更新。
      this.#holdWriteUntilExit(job, child);
      if (process.platform === 'win32') {
        // Windows 下使用 taskkill /T /F 确保 cmd 包装器与其拉起的 codex 子进程一并终止
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      } else {
        try {
          child.kill('SIGTERM');
        } catch {
          // 忽略已退出进程的错误
        }
      }
    }

    const updated = this.finishJob(jobId, status, { error: '用户主动取消任务' });
    return { cancelled: true, job: updated, message: `已终止任务 ${jobId}` };
  }

  /**
   * 逐条取消仍在运行的任务，保留已结束和未找到的原因。
   * @param {string[]} jobIds 待取消的任务编号
   * @returns {object|Promise<object>} 逐条结果、取消与跳过计数，纯独立进程仍同步返回
   */
  cancelJobs(jobIds) {
    const ids = cleanJobIds(jobIds);
    const pending = ids.map((id) => this.cancelJob(id, 'failed'));
    /** 按原请求顺序汇总各个中断结果，返回批量计数和明细。 */
    function summarize(responses) {
      const results = responses.map((result, i) => ({
        jobId: ids[i], status: result.cancelled ? 'cancelled' : result.job ? 'skipped' : 'not_found', ...result,
      }));
      const cancelledCount = results.filter((item) => item.cancelled).length;
      return { total: results.length, cancelledCount, skippedCount: results.length - cancelledCount, results };
    }
    return pending.some((result) => result instanceof Promise) ? Promise.all(pending).then(summarize) : summarize(pending);
  }

  /**
   * 标记任务已完成代码回滚，记录回滚时间并在时间线追加审计事件
   * @param {string} jobId 任务 ID
   * @param {string} detail 回滚摘要说明
   * @returns {object|null} 更新后的任务快照
   */
  markJobRolledBack(jobId, detail) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    const now = new Date().toISOString();
    job.rolledBack = true;
    job.rolledBackAt = now;
    job.updatedAt = now;
    this.appendEvent(jobId, {
      type: 'lifecycle',
      title: '已回滚本次任务改动',
      detail: detail || '已按任务前 Git 快照还原磁盘文件',
    });
    this.#persist();
    return this.getJob(jobId);
  }

  /**
   * 为尚未绑定对话 ID 的任务补齐 conversationId（仅在原字段为空时生效，避免覆盖既有归属）
   * @param {string} jobId 任务 ID
   * @param {string} conversationId 目标对话 ID
   * @param {string} [conversationTitle] 对话标题（可选）
   * @returns {object|null} 更新后的任务快照
   */
  bindJobConversation(jobId, conversationId, conversationTitle = '') {
    const job = this.jobs.get(jobId);
    const cleanedConvId = String(conversationId || '').trim();
    if (!job || !cleanedConvId) return null;
    if (String(job.conversationId || '').trim()) {
      return this.getJob(jobId);
    }
    job.conversationId = cleanedConvId;
    const cleanedTitle = String(conversationTitle || '').trim().slice(0, 80);
    if (cleanedTitle && !job.conversationTitle) {
      job.conversationTitle = cleanedTitle;
    }
    job.updatedAt = new Date().toISOString();
    this.#persist();
    return this.getJob(jobId);
  }

  /**
   * 根据 Codex 会话 threadId 查找最近一条匹配的任务，用于返工时自动继承原对话 ID
   * @param {string} threadId Codex 会话线程 ID
   * @returns {object|null} 匹配的任务快照
   */
  findJobByThreadId(threadId) {
    const tid = String(threadId || '').trim();
    if (!tid) return null;
    const matched = this.listJobs().find((j) => j.threadId === tid);
    return matched || null;
  }

  /** 检查指定线程的全部已知记录，返回是否存在临时父会话，避免复制大量历史消息。 */
  isEphemeralThread(threadId) {
    for (const job of this.jobs.values()) {
      if (job.threadId === threadId && job.ephemeral) return true;
    }
    return false;
  }

  /**
   * 查找工作目录内最近的可续聊会话，分组和对话必须来自同一条任务记录。
   * @param {string} cwd 目标工作区路径
   * @returns {object|null} 匹配的任务快照
   */
  findLatestJobByCwd(cwd) {
    const key = normalizeProjectPath(cwd);
    if (!key) return null;
    const matched = this.listJobs().find(
      (j) => normalizeProjectPath(j.cwd) === key && Boolean(j.threadId) && !j.ephemeral &&
        // 旧记录可能在打开会话前就存入请求编号，失败且没有轮次凭据时不能作为最近会话。
        (j.kind !== 'resume' || j.status === 'completed' || Boolean(j.turnId)),
    );
    return matched || null;
  }

  /**
   * 删除单条或全部已完成的历史任务（支持按对话 ID、任务 ID 集合、单目录、多文件夹分组目录列表或显式项目名筛选）
   * @param {string|undefined} jobId 指定任务 ID；若传 "ALL_FINISHED" 则清空所有非运行中任务
   * @param {string|{ cwd?: string, cwds?: string[], projectName?: string, conversationId?: string, jobIds?: string[], unboundOnly?: boolean }} [filter] 可选过滤条件（兼容旧版纯 cwd 字符串）
   * @returns {{ deletedCount: number }} 删除条数
   */
  deleteJob(jobId, filter = '') {
    const scope = typeof filter === 'string' ? { cwd: filter } : filter || {};
    const conversationId = String(scope.conversationId || '').trim();
    const projectName = String(scope.projectName || '').trim().toLowerCase();
    const cwd = normalizeProjectPath(scope.cwd);
    const cwds = new Set((Array.isArray(scope.cwds) ? scope.cwds : []).map(normalizeProjectPath).filter(Boolean));
    // 显式空集合不能退化为无条件清理，互斥的归属条件也不应命中任何任务。
    const jobIds = Array.isArray(scope.jobIds) ? new Set(cleanJobIds(scope.jobIds)) : null;
    if (jobIds?.size === 0 || (scope.unboundOnly && conversationId)) return { deletedCount: 0 };

    /** 检查候选任务是否已结束且符合全部清理范围，单删与批删使用相同的归属保护。 */
    function matches(job) {
      if (!job || job.status === 'running') return false;
      const owner = String(job.conversationId || '').trim();
      if (scope.unboundOnly && owner) return false;
      // 对话清理包含本对话及显式选中的未归属任务，编号不能授权删除其他对话的记录。
      if (conversationId || jobIds) {
        const inConversation = conversationId && owner === conversationId;
        if (!inConversation && (owner || !jobIds?.has(job.id))) return false;
      }
      if (projectName && String(job.projectName || '').trim().toLowerCase() !== projectName) return false;
      const key = normalizeProjectPath(job.cwd);
      return (!cwd || key === cwd) && (!cwds.size || cwds.has(key));
    }

    let deletedCount = 0;
    const ids = jobId === 'ALL_FINISHED' ? this.jobs.keys() : [jobId];
    for (const id of ids) {
      if (!matches(this.jobs.get(id))) continue;
      this.jobs.delete(id);
      deletedCount += 1;
    }
    if (deletedCount) this.#persist();
    return { deletedCount };
  }

  /**
   * 获取单个任务快照，实时计算耗时、静默时长和当前轮次能否接受纠偏
   * @param {string} jobId 任务 ID
   * @returns {object|null} 任务副本
   */
  getJob(jobId) {
    const rawJob = this.jobs.get(jobId);
    if (!rawJob) return null;
    const job = this.#normalizeJobFields(rawJob);
    const endMs = job.finishedAt ? Date.parse(job.finishedAt) : Date.now();
    const startMs = Date.parse(job.createdAt);
    const elapsedSec = Number.isFinite(startMs) ? Math.max(0, Math.round((endMs - startMs) / 1000)) : 0;
    const lastEvtMs = Date.parse(job.lastEventAt || job.updatedAt || job.createdAt);
    const idleSec =
      job.status === 'running' && Number.isFinite(lastEvtMs)
        ? Math.max(0, Math.round((Date.now() - lastEvtMs) / 1000))
        : 0;
    return {
      ...structuredClone(job),
      // 轮次结束和任务落盘之间存在时间差，不能仅凭历史编号判断能否纠偏。
      canSteer: job.status === 'running' && job.engine === 'app-server' &&
        Boolean(job.threadId && job.turnId && this.#turnControls.get(jobId)?.active()),
      elapsedSec,
      idleSec,
    };
  }

  /**
   * 按创建时间倒序查询指定分组，空组名不会匹配未分组的历史任务。
   * @param {string} groupId 分组标识
   * @param {number} limit 返回条数上限
   * @returns {object[]} 匹配的任务快照
   */
  listJobsByGroup(groupId, limit = MAX_STORED_JOBS) {
    const key = String(groupId || '').trim().slice(0, 80);
    if (!key) return [];
    return [...this.jobs.values()].filter((job) => job.groupId === key)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, limit).map((job) => this.getJob(job.id));
  }

  /**
   * 检查真实写入目录中正在运行或等待进程退出的任务，包含已知实际目录的独立工作树。
   * @param {string} cwd 待写入的工作目录
   * @returns {object|null} 冲突任务的快照，未命中时返回空值
   */
  findConflictingWriteJob(cwd) {
    const key = normalizeWritePath(cwd);
    for (const job of this.jobs.values()) {
      const jobKey = this.#writePathKeys.get(job.id) ?? normalizeWritePath(job.cwd);
      if (job.status === 'running' && job.sandbox === 'workspace-write' &&
          (!job.worktree || job.engine === 'app-server') && jobKey === key) return this.getJob(job.id);
    }
    // 历史记录可以先被删除或裁剪，不能因此提前放行下一次写入。
    for (const pending of this.#exitingWrites.values()) {
      if (pending.key === key) return this.getJob(pending.job.id) ?? structuredClone(pending.job);
    }
    return null;
  }

  /**
   * 检查当前是否存在运行中或尚未完全释放写入占用的任务
   * @returns {boolean} 是否存在活跃任务
   */
  hasRunningJobs() {
    if (this.#exitingWrites.size > 0) return true;
    for (const job of this.jobs.values()) {
      if (job.status === 'running') return true;
    }
    return false;
  }

  /**
   * 统计当前处于运行中的任务数量
   * @returns {number} 运行中任务数
   */
  countRunningJobs() {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.status === 'running') count += 1;
    }
    return count;
  }

  /**
   * 在无运行中任务的前提下热切换持久化目录并重新加载历史任务
   * @param {string} nextDataDir 新的数据目录绝对路径
   */
  reloadFromDir(nextDataDir) {
    if (this.hasRunningJobs()) {
      throw new Error('存在运行中的任务，禁止热切换任务存储目录');
    }
    const resolvedDir = String(nextDataDir || '').trim();
    if (!resolvedDir) {
      throw new Error('JobStore 切换目录需要非空的 nextDataDir');
    }
    this.dataDir = path.resolve(resolvedDir);
    this.filePath = path.join(this.dataDir, 'jobs.json');
    this.jobs.clear();
    this.processes.clear();
    this.waiters.clear();
    this.#exitingWrites.clear();
    this.#turnControls.clear();
    this.#pinnedJobs.clear();
    this.#writePathKeys.clear();
    this.#loadFromDisk();
  }

  /**
   * 按创建时间倒序返回任务列表
   * @param {number} limit 返回条数上限
   * @returns {object[]} 任务数组
   */
  listJobs(limit = MAX_STORED_JOBS) {
    return Array.from(this.jobs.values())
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, limit)
      .map((item) => this.getJob(item.id));
  }
}
