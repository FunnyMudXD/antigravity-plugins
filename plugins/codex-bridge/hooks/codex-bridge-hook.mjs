import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDirState } from '../server/data-dir.mjs';

const THROTTLE_MS = 60_000;

/**
 * 兼容宿主的两种字段拼写，排除取消、异常、尚未空闲及已经续跑的停机事件。
 * @param {object} input 宿主发送的停机信息
 * @returns {boolean} 是否可进行一次兜底提醒
 */
function isNormalStop(input) {
  const reason = input.terminationReason ?? input.termination_reason ?? input.stopReason ?? input.stop_reason;
  return !input.error && !(input.continuationActive ?? input.continuation_active ?? input.stop_hook_active) &&
    (input.fullyIdle ?? input.fully_idle ?? true) === true &&
    (input.executionNum ?? input.execution_num ?? 0) === 0 &&
    (reason === undefined || ['NO_TOOL_CALL', 'TERMINAL_STEP_TYPE', 'NORMAL', 'COMPLETED', 'END_TURN'].includes(String(reason).toUpperCase()));
}

/**
 * 只依据状态和已确认的告警次数确定事件，返回固定状态名或空字符串。
 * @param {object} job 持久化的任务记录
 * @param {boolean} stopping 是否正在停机
 * @returns {string} 待通知的事件类型
 */
function pendingEvent(job, stopping) {
  if (stopping) return job.status === 'running' ? 'running' : '';
  if (job.status === 'completed' || job.status === 'failed') {
    return job.ackedStatus === job.status ? '' : job.status;
  }
  if (job.status === 'running' && job.stalled === true &&
      Number.isSafeInteger(job.stallCount) && job.stallCount > (job.ackedStallCount ?? 0)) {
    return 'stalled';
  }
  return '';
}

/**
 * 按对话和任务记录通知游标，只有游标成功落盘后才允许宿主注入提醒。
 * @param {string} file 游标文件路径
 * @param {object[]} jobs 全部任务，用于清理已删除任务的游标
 * @param {string} conversation 当前对话编号
 * @param {boolean} stopping 是否为停机兜底
 * @returns {object} 宿主原生 Hook 响应，无提醒时返回空对象
 */
function collectNotifications(file, jobs, conversation, stopping) {
  // 首次通知尚无游标，已有文件损坏时交由入口静默放行。
  const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  if (!state || typeof state !== 'object' || Array.isArray(state)) return {};
  const now = Date.now();
  const groups = new Map();
  const activeKeys = new Set();
  for (const job of jobs) {
    // 任务编号是唯一允许进入模板的动态字符串，正文、命令和错误信息一律忽略。
    if (typeof job?.id !== 'string' || !/^job_[A-Za-z0-9_-]{1,80}$/.test(job.id)) continue;
    const owner = job.conversationId ?? job.conversation_id;
    const key = JSON.stringify([owner, job.id]);
    activeKeys.add(key);
    if (owner !== conversation) continue;
    const event = pendingEvent(job, stopping);
    if (!event) continue;
    const cursor = state[key] ??= {};
    if (stopping) {
      if (cursor.stopped) continue;
      cursor.stopped = true;
    } else {
      // 不同任务分别节流，新一轮停滞或从停滞转终态均可立即通知。
      const version = `${event}:${job.stallCount ?? 0}`;
      if (cursor.version === version && now - cursor.at < THROTTLE_MS) continue;
      cursor.version = version;
      cursor.at = now;
    }
    if (!groups.has(event)) groups.set(event, []);
    groups.get(event).push(job.id);
  }
  if (!groups.size) return {};
  for (const key of Object.keys(state)) {
    if (!activeKeys.has(key)) delete state[key];
  }
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(state), 'utf8');
    // Windows 短暂占用游标时最多重试两次，其他错误交给入口静默放行。
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(temp, file);
        break;
      } catch (err) {
        if (process.platform !== 'win32' || attempt >= 2 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }

  if (stopping) {
    const ids = groups.get('running');
    return { decision: 'continue', reason: `[Codex Bridge] 仍有 ${ids.length} 个后台任务正在运行（running）：${ids.join('、')}。请调用 codex_job_status(job_id) 查看进度或等待完成。` };
  }
  const labels = { completed: '已完成', failed: '失败', stalled: '停滞' };
  const parts = [];
  for (const [event, ids] of groups) {
    parts.push(`${labels[event]}（${event}）${ids.length} 个：${ids.join('、')}`);
  }
  const message = `[Codex Bridge] ${parts.join('；')}。请调用 codex_job_status(job_id) 查看详情并消警。`;
  return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
}

/**
 * 读取本对话任务并串行更新游标。并发调用遇锁时立即放行，避免重复阻止停机。
 * @param {object} input 标准输入中的生命周期事件
 * @returns {object} 提醒响应或空对象
 */
function handleHook(input) {
  const event = input.hookEventName ?? input.hook_event_name ?? input.event ?? process.argv[2];
  const conversation = input.conversation_id ?? input.conversationId;
  if (typeof conversation !== 'string' || !conversation.trim()) return {};
  const stopping = event === 'Stop';
  if (stopping ? !isNormalStop(input) : event !== 'PreInvocation') return {};
  // 与 MCP Server 共享同一套目录与自定义指针解析逻辑，确保始终读取同一真源目录
  const { activeDataDir: dir } = resolveDataDirState({
    argv: [],
    env: process.env,
    allowCreate: false,
    verifyWritable: false,
  });
  const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  if (!config || typeof config !== 'object' || Array.isArray(config) || config.enableHooks === false) return {};
  const file = path.join(dir, 'hook-state.json');
  const lock = `${file}.lock`;
  // 宿主 5 秒后会强制终止脚本，遗留锁超过两倍超时才允许清理。
  if (fs.existsSync(lock) && Date.now() - fs.statSync(lock).mtimeMs > 10_000) fs.unlinkSync(lock);
  fs.writeFileSync(lock, '', { flag: 'wx' });
  try {
    const jobs = JSON.parse(fs.readFileSync(path.join(dir, 'jobs.json'), 'utf8'));
    return Array.isArray(jobs) ? collectNotifications(file, jobs, conversation.trim(), stopping) : {};
  } finally {
    fs.unlinkSync(lock);
  }
}

// 输入、数据目录或游标不可用时均不得中断宿主，也不得把异常正文写入上下文。
let response = {};
try {
  response = handleHook(JSON.parse(fs.readFileSync(0, 'utf8')));
} catch {
  response = {};
}
process.stdout.write(JSON.stringify(response));
