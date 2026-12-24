import { z } from 'zod';
import type { CodexProfile, JobItem, PaneScopeMeta, PluginConfig, StorageInfo } from './app';

/**
 * 创建面板内存草稿库。createForm 为首次进入的会话生成独立表单，返回按会话和任务取草稿的接口。
 */
export function createDraftStore<T>(createForm: () => T) {
  const forms = new Map<string, T>();
  const jobs = new Map<string, { steerInput: string; resumeInput: string }>();
  return {
    /** 按会话编号取回发单表单，保留预设、技能和未提交的指令。 */
    dispatch(conversationId: string): T {
      if (!forms.has(conversationId)) forms.set(conversationId, createForm());
      return forms.get(conversationId)!;
    },
    /** 首次生成临时会话编号时，将空会话下已输入的发单草稿迁移到新会话，避免丢失用户输入。 */
    migrateDispatch(fromConversationId: string, toConversationId: string): void {
      if (!toConversationId || fromConversationId === toConversationId) return;
      if (forms.has(fromConversationId) && !forms.has(toConversationId)) {
        forms.set(toConversationId, forms.get(fromConversationId)!);
        forms.delete(fromConversationId);
      }
    },
    /** 按会话和任务编号取回同一份草稿，异步提交完成后可通过原引用精确清理。 */
    job(conversationId: string, jobId: string) {
      const key = JSON.stringify([conversationId, jobId]);
      if (!jobs.has(key)) jobs.set(key, { steerInput: '', resumeInput: '' });
      return jobs.get(key)!;
    },
  };
}

/** 返回终态任务可安全续聊的持久线程编号，空值表示禁止返工或分叉。 */
export function followupThreadId(job: JobItem): string {
  if (job.status === 'running' || job.ephemeral || typeof job.threadId !== 'string') return '';
  const id = job.threadId.trim();
  // 沿用执行器允许的标识符字符，额外拒绝可能被命令行解释为选项的前导短横线。
  return /^(?!-)[a-zA-Z0-9._:/@~^-]+$/.test(id) ? id : '';
}

/** 判断任务能否接收纠偏。仅在旧快照缺少能力标记时才根据引擎和轮次编号推断。 */
export function canSteerJob(job: JobItem): boolean {
  if (job.status !== 'running' || job.engine !== 'app-server') return false;
  return job.canSteer === undefined ? Boolean(job.threadId && job.turnId) : job.canSteer === true;
}

/** 从可见任务 jobs 中定位 child 的父任务。明确指定的父任务不可见时，不跳到同线程的其他返工记录。 */
export function findParentJob(jobs: JobItem[], child: JobItem): JobItem | undefined {
  const id = child.parentJobId?.trim();
  if (id) return jobs.find((job) => job.id === id);
  const thread = child.parentThreadId?.trim();
  return thread ? jobs.find((job) => job.threadId === thread) : undefined;
}

/**
 * 生成轻量级状态结构签名，避免每次轮询对数 MB 任务对象执行完整 JSON.stringify
 * @param jobs 任务列表
 * @param config 插件配置
 * @param profile 本机档案
 * @param activeCwd 当前项目目录
 * @param scopeMeta 侧栏隔离感知摘要
 * @returns 轻量签名字符串
 */
export function computeDashboardSignature(
  jobs: JobItem[],
  config: PluginConfig | null,
  profile: CodexProfile | null,
  activeCwd: string,
  scopeMeta: PaneScopeMeta | null = null,
  storageInfo: StorageInfo | null = null,
  runningJobsCount = 0,
): string {
  // 摘要列表只有前 12 条未归属记录，完整元数据还包含总数、可清理数和关联对话。
  // 大段日志与汇报沿用服务端更新时间及长度，避免每轮复制全部正文。
  const jobSig = jobs.map((j) => [
    j.id, j.status, j.engine, j.engineFallback, j.parentThreadId, j.parentJobId, j.threadId,
    j.turnId, j.canSteer, j.ephemeral, j.groupId, j.phase, j.elapsedSec, j.idleSec, j.updatedAt,
    j.events?.length, j.changedFiles?.length, j.lastMessage?.length, j.rolledBack, j.stalled,
    j.isSummary, j.cwd, j.projectName, j.conversationId, j.model, j.sandbox, j.worktree,
    j.slimRuntime, j.slimFallback, j.handoffToBackground, j.noChangesWarning, j.schemaPreset,
    j.schemaError, j.kind, j.source, j.prompt?.slice(0, 240), j.skills, j.rulesMeta,
  ]);
  return JSON.stringify([activeCwd, config, profile, scopeMeta, storageInfo, runningJobsCount, jobSig]);
}

/**
 * HTML 文本转义，防止任务输出或路径触发 XSS
 * @param value 原始文本
 * @returns 安全转义后的字符串
 */
export function esc(value: unknown): string {
  // 模型数据可能含有覆盖 toString 的对象，未知对象不能参与 HTML 字符串转换。
  if (typeof value === 'object' || typeof value === 'function') return '';
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 详情区大文本块默认折叠阈值（字符数），避免数十万字日志一次性塞入 WebView 造成卡顿黑屏 */
const MAX_INLINE_TEXT_CHARS = 12000;

/**
 * 渲染支持按需展开的大文本容器，超过阈值时默认截断并附带展开/收起按钮
 * @param expandedBlocks 已展开的文本块键集合
 * @param rawText 原始文本内容
 * @param blockKey 唯一展开键（如 `${jobId}:lastMessage`）
 * @param boxClass 容器 CSS 类名（result-box / doctor-box）
 * @param scrollKey 滚动记忆键名
 * @param extraStyle 附加行内样式
 * @returns HTML 字符串
 */
export function renderCappedTextBlock(
  expandedBlocks: ReadonlySet<string>,
  rawText: string,
  blockKey: string,
  boxClass: string,
  scrollKey: string,
  extraStyle = '',
): string {
  const text = String(rawText || '');
  const isLong = text.length > MAX_INLINE_TEXT_CHARS;
  const isExpanded = expandedBlocks.has(blockKey);
  const displayText = isLong && !isExpanded ? `${text.slice(0, MAX_INLINE_TEXT_CHARS)}\n\n……（内容较长已折叠，点击下方按钮查看全部）` : text;
  const sizeKb = Math.max(1, Math.ceil(text.length / 1024));
  const styleAttr = extraStyle ? ` style="${esc(extraStyle)}"` : '';
  const toggleBtn = isLong
    ? `<button type="button" class="text-expand-btn" data-expand-text="${esc(blockKey)}">${
        isExpanded ? '收起长文本' : `展开全部（约 ${sizeKb} KB）`
      }</button>`
    : '';
  return `<div class="${esc(boxClass)}" data-scroll-key="${esc(scrollKey)}"${styleAttr}>${esc(displayText)}</div>${toggleBtn}`;
}

/**
 * 将位于当前工作目录下的改动文件路径转为精简相对路径，减少狭长侧边栏的换行占用
 * @param filePath 原始文件路径
 * @param cwd 当前任务工作目录
 * @returns 展示用的精简路径文案
 */
export function formatRelativeFileLabel(filePath: string, cwd: string): string {
  const unifiedFile = String(filePath || '').replace(/\\/g, '/');
  const unifiedCwd = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!unifiedCwd) return unifiedFile;
  const cmpFile = /^[a-zA-Z]:/.test(unifiedFile) ? unifiedFile.toLowerCase() : unifiedFile;
  const cmpCwd = /^[a-zA-Z]:/.test(unifiedCwd) ? unifiedCwd.toLowerCase() : unifiedCwd;
  if (cmpFile.startsWith(`${cmpCwd}/`)) {
    return unifiedFile.slice(unifiedCwd.length + 1);
  }
  return unifiedFile;
}

// 与服务端三个内置契约对齐。拒绝缺字段、额外字段和隐式类型转换，避免把异常结果展示成成功。
const strings = z.array(z.string());
const contracts = {
  'review-findings': z.object({
    overallVerdict: z.string(),
    summary: z.string(),
    findings: z.array(z.object({
      severity: z.string(), file: z.string(), line: z.number().finite(),
      issue: z.string(), suggestion: z.string(),
    }).strict()),
  }).strict(),
  'code-change': z.object({
    applied: z.boolean(), summary: z.string(), modifiedAreas: strings, verificationCommands: strings, risks: strings,
  }).strict(),
  'research-brief': z.object({
    conclusion: z.string(), evidenceFiles: strings, openQuestions: strings,
  }).strict(),
};

/**
 * 识别结构化结果契约类型（优先使用显式 schemaPreset，缺省时按特征字段安全推断）
 * @param selected 当前选中的任务
 * @returns 识别出的契约类型名
 */
function detectStructuredPreset(selected: JobItem): 'review-findings' | 'code-change' | 'research-brief' | 'custom' {
  const preset = typeof selected.schemaPreset === 'string' ? selected.schemaPreset.trim() : '';
  if (preset === 'review-findings' || preset === 'code-change' || preset === 'research-brief') {
    return preset;
  }
  if (preset) return 'custom';
  const val = selected.structuredResult;
  if (!val || typeof val !== 'object' || Array.isArray(val)) return 'custom';
  const rec = val as Record<string, unknown>;
  if ('overallVerdict' in rec || 'findings' in rec) return 'review-findings';
  if ('applied' in rec || 'modifiedAreas' in rec) return 'code-change';
  if ('conclusion' in rec || 'evidenceFiles' in rec) return 'research-brief';
  return 'custom';
}

/**
 * 渲染内置结构化契约专用卡片视图（支持 review-findings / code-change / research-brief 及原始 JSON 切换）
 * @param selected 当前选中的任务
 * @param rawMode 是否手动选择原始 JSON
 * @param expandedBlocks 已展开的文本块键集合
 * @returns 结构化输出区块 HTML
 */
export function renderStructuredResultSection(
  selected: JobItem, rawMode = false, expandedBlocks: ReadonlySet<string> = new Set(),
): string {
  if (selected.structuredResult == null) {
    return selected.schemaError
      ? `<div class="warn-banner" style="margin-top:10px;"><strong>结构化契约解析警告：</strong>${esc(selected.schemaError)}</div>`
      : '';
  }

  const presetKind = detectStructuredPreset(selected);
  const parsed = presetKind === 'custom' ? null : contracts[presetKind].safeParse(selected.structuredResult);
  const invalid = parsed?.success === false;
  const showRaw = !parsed?.success || rawMode;
  let cardBodyHtml: string;
  if (showRaw) {
    // 原始值始终先序列化再转义，不对未知字段执行 String() 或调用其 toString。
    const warning = invalid ? '<div class="warn-banner">契约格式异常，以下为原始 JSON。</div>' : '';
    cardBodyHtml = warning + renderCappedTextBlock(
      expandedBlocks, JSON.stringify(selected.structuredResult, null, 2), `${selected.id}:structured`,
      'doctor-box', 'box-structured-result', 'margin-top:6px;',
    );
  } else {
    const data = parsed.data;
    if ('overallVerdict' in data) {
      const verdict = data.overallVerdict.trim();
      const verdictLower = verdict.toLowerCase();
      const verdictCls =
        verdictLower === 'pass'
          ? 'badge-completed'
          : verdictLower.includes('high') || verdictLower.includes('fail') || verdictLower.includes('reject')
            ? 'badge-failed'
            : 'badge-warn';
      const summary = data.summary.trim();
      const findings = data.findings;

      const findingsHtml =
        findings.length > 0
          ? `<div class="finding-list">
              ${findings
                .map((f) => {
                  const sev = f.severity.trim().toLowerCase();
                  const sevCls = sev === 'high' ? 'badge-failed' : sev === 'medium' ? 'badge-warn' : 'badge-muted';
                  const file = f.file.trim();
                  const line = f.line;
                  const fileLabel = file ? `${formatRelativeFileLabel(file, selected.cwd)}${line > 0 ? `:${line}` : ''}` : '';
                  const issue = f.issue.trim();
                  const suggestion = f.suggestion.trim();
                  return `
                    <div class="finding-card severity-${esc(sev)}">
                      <div class="finding-head">
                        <span class="badge ${sevCls}">${esc(sev.toUpperCase())}</span>
                        ${
                          file
                            ? `<button type="button" class="finding-file-btn" data-open-file="${esc(file)}" title="${esc(file)}${line > 0 ? ` 第 ${line} 行` : ''}">${esc(fileLabel)}</button>`
                            : ''
                        }
                      </div>
                      ${issue ? `<div class="finding-issue">${esc(issue)}</div>` : ''}
                      ${suggestion ? `<div class="finding-suggestion"><strong>建议：</strong>${esc(suggestion)}</div>` : ''}
                    </div>
                  `;
                })
                .join('')}
            </div>`
          : `<div class="structured-empty">${verdictLower === 'pass' ? '未发现阻塞性问题' : '未列出具体问题'}</div>`;

      cardBodyHtml = `
        <div class="structured-card">
          <div class="structured-verdict-row">
            <span class="badge ${verdictCls}">${esc(verdict)}</span>
            <span class="structured-count tabular">共 ${findings.length} 条发现</span>
          </div>
          ${summary ? `<div class="structured-summary">${esc(summary)}</div>` : ''}
          ${findingsHtml}
        </div>
      `;
    } else if ('applied' in data) {
      const { applied, summary, modifiedAreas, verificationCommands: verifyCmds, risks } = data;

      cardBodyHtml = `
        <div class="structured-card">
          <div class="structured-verdict-row">
            <span class="badge ${applied ? 'badge-completed' : 'badge-warn'}">${applied ? '已落盘修改' : '尚未落盘'}</span>
            <span class="structured-count tabular">${modifiedAreas.length} 处改动 · ${risks.length} 项风险</span>
          </div>
          ${summary ? `<div class="structured-summary">${esc(summary)}</div>` : ''}
          ${
            modifiedAreas.length > 0
              ? `<div class="structured-subblock"><div class="structured-sublabel">涉及区域</div><ul class="structured-list">${modifiedAreas.map((a) => `<li>${esc(a)}</li>`).join('')}</ul></div>`
              : ''
          }
          ${
            verifyCmds.length > 0
              ? `<div class="structured-subblock"><div class="structured-sublabel">验证命令</div><div class="structured-cmd-list">${verifyCmds.map((c) => `<code>${esc(c)}</code>`).join('')}</div></div>`
              : ''
          }
          ${
            risks.length > 0
              ? `<div class="structured-subblock"><div class="structured-sublabel">遗留风险</div><ul class="structured-list structured-list-warn">${risks.map((r) => `<li>${esc(r)}</li>`).join('')}</ul></div>`
              : ''
          }
        </div>
      `;
    } else {
      const { conclusion, evidenceFiles, openQuestions } = data;

      cardBodyHtml = `
        <div class="structured-card">
          ${conclusion ? `<div class="structured-summary">${esc(conclusion)}</div>` : ''}
          ${
            evidenceFiles.length > 0
              ? `<div class="structured-subblock"><div class="structured-sublabel">关键证据文件</div><div class="file-chips">${evidenceFiles.map((fp) => `<button type="button" class="file-chip" data-open-file="${esc(fp)}" title="${esc(fp)}">${esc(formatRelativeFileLabel(fp, selected.cwd))}</button>`).join('')}</div></div>`
              : ''
          }
          ${
            openQuestions.length > 0
              ? `<div class="structured-subblock"><div class="structured-sublabel">待确认问题</div><ul class="structured-list">${openQuestions.map((q) => `<li>${esc(q)}</li>`).join('')}</ul></div>`
              : ''
          }
        </div>
      `;
    }
  }

  const modeToggleHtml =
    parsed?.success
      ? `<div class="structured-mode-group" role="group" aria-label="结构化输出视图模式">
          <button type="button" data-structured-mode="card" data-structured-job="${esc(selected.id)}" aria-pressed="${!showRaw}">卡片</button>
          <button type="button" data-structured-mode="raw" data-structured-job="${esc(selected.id)}" aria-pressed="${showRaw}">JSON</button>
        </div>`
      : '';

  return `
    <div class="structured-section">
      <div class="structured-section-head">
        <span>结构化契约输出 · ${esc(selected.schemaPreset || presetKind)}</span>
        ${modeToggleHtml}
      </div>
      ${cardBodyHtml}
    </div>
  `;
}
