import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppServerClient, getRecentRateLimits, readHotRateLimits } from './app-server-client.mjs';
import { spawnCodex } from './codex-runner.mjs';

/**
 * 解析 ~/.codex 目录路径（支持 CODEX_HOME 环境变量或自定义路径覆盖）
 * @param {string|undefined} customHome 可选自定义路径
 * @returns {string} codex 配置根目录
 */
export function resolveCodexHome(customHome) {
  if (customHome && String(customHome).trim()) {
    return path.resolve(String(customHome).trim());
  }
  if (process.env.CODEX_HOME && process.env.CODEX_HOME.trim()) {
    return path.resolve(process.env.CODEX_HOME.trim());
  }
  return path.join(os.homedir(), '.codex');
}

/**
 * 从 ~/.codex/config.toml 顶层只读提取默认模型、推理强度与服务层级
 * @param {string} codexHome codex 配置根目录
 * @returns {{ defaultModel: string, reasoningEffort: string, serviceTier: string }} 默认模型配置
 */
function readCodexConfigToml(codexHome) {
  const result = {
    defaultModel: '',
    reasoningEffort: '',
    serviceTier: '',
  };
  const configPath = path.join(codexHome, 'config.toml');
  if (!fs.existsSync(configPath)) return result;

  try {
    const lines = fs.readFileSync(configPath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      // 仅读取顶层键值，遇到第一个 [section] 即停止，避免误读子配置段
      if (line.startsWith('[')) break;

      const match = line.match(/^([a-zA-Z0-9_-]+)\s*=\s*["']([^"']*)["']/);
      if (!match) continue;
      const [, key, value] = match;
      if (key === 'model') result.defaultModel = value;
      else if (key === 'model_reasoning_effort') result.reasoningEffort = value;
      else if (key === 'service_tier') result.serviceTier = value;
    }
  } catch {
    // 读取失败时返回空默认值，不影响面板打开
  }
  return result;
}

/**
 * 从 ~/.codex/models_cache.json 读取本机可用模型候选列表
 * @param {string} codexHome codex 配置根目录
 * @returns {string[]} 模型 slug 列表
 */
function readAvailableModels(codexHome) {
  const cachePath = path.join(codexHome, 'models_cache.json');
  if (!fs.existsSync(cachePath)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (!Array.isArray(data?.models)) return [];
    return data.models
      .map((m) => (typeof m?.slug === 'string' ? m.slug.trim() : ''))
      .filter(Boolean)
      .slice(0, 30);
  } catch {
    return [];
  }
}

/**
 * 从 ~/.codex/auth.json 安全提取登录用户与套餐信息（绝不返回任何 token 或 api_key）
 * @param {string} codexHome codex 配置根目录
 * @returns {object} 安全的账号摘要对象
 */
function readCodexAccount(codexHome) {
  const empty = {
    loggedIn: false,
    authMode: '',
    email: '',
    name: '',
    planType: '',
    subscriptionUntil: '',
  };
  const authPath = path.join(codexHome, 'auth.json');
  if (!fs.existsSync(authPath)) return empty;

  try {
    const auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    const authMode = String(auth?.auth_mode || (auth?.OPENAI_API_KEY ? 'api_key' : '')).trim();
    const idToken = auth?.tokens?.id_token;

    if (typeof idToken === 'string' && idToken.includes('.')) {
      const parts = idToken.split('.');
      if (parts.length >= 2) {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        const oaiAuth = payload?.['https://api.openai.com/auth'] || {};
        return {
          loggedIn: true,
          authMode: authMode || 'chatgpt',
          email: String(payload?.email || ''),
          name: String(payload?.name || ''),
          planType: String(oaiAuth?.chatgpt_plan_type || ''),
          subscriptionUntil: String(oaiAuth?.chatgpt_subscription_active_until || ''),
        };
      }
    }

    if (auth?.OPENAI_API_KEY) {
      return {
        loggedIn: true,
        authMode: 'api_key',
        email: '',
        name: 'API Key 模式',
        planType: 'api',
        subscriptionUntil: '',
      };
    }
  } catch {
    // 忽略解析异常，返回未登录兜底
  }

  return empty;
}

/**
 * 递归收集指定目录下的 .jsonl 会话文件及其修改时间
 * @param {string} dir 目录路径
 * @param {Array<{ filePath: string, mtimeMs: number }>} acc 结果数组
 * @returns {Array<{ filePath: string, mtimeMs: number }>} 文件列表
 */
function collectSessionJsonlFiles(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        collectSessionJsonlFiles(fullPath, acc);
      } else if (entry.name.endsWith('.jsonl')) {
        const stat = fs.statSync(fullPath);
        acc.push({ filePath: fullPath, mtimeMs: stat.mtimeMs });
      }
    }
  } catch {
    // 忽略无权限子目录
  }
  return acc;
}

/**
 * 规范化单个用量窗口（兼容本地 JSONL 的 snake_case 与 app-server 的 camelCase 字段）
 * @param {object|null|undefined} win 原始窗口对象
 * @param {number} nowSec 当前 Unix 秒级时间戳
 * @returns {object|null} 规范化后的窗口信息
 */
function normalizeRateWindow(win, nowSec) {
  if (!win || typeof win !== 'object') return null;
  const usedPercent = Number(win.used_percent ?? win.usedPercent);
  const windowMinutes = Number(win.window_minutes ?? win.windowDurationMins);
  const resetsAtSec = Number(win.resets_at ?? win.resetsAt);
  if (!Number.isFinite(usedPercent)) return null;

  const isExpired = Number.isFinite(resetsAtSec) && resetsAtSec > 0 && resetsAtSec <= nowSec;
  return {
    usedPercent: Math.max(0, Math.min(100, Math.round(usedPercent))),
    windowMinutes: Number.isFinite(windowMinutes) ? windowMinutes : 0,
    resetsAt: Number.isFinite(resetsAtSec) && resetsAtSec > 0 ? new Date(resetsAtSec * 1000).toISOString() : '',
    isExpired,
  };
}

/** 读取单个会话日志尾部数据的最大字节数（256 KB），避免整文件读取数十 MB 日志 */
const SESSION_TAIL_READ_BYTES = 256 * 1024;

/** 默认 codexProfile 内存缓存有效期（30 秒），降低高频轮询时的同步磁盘扫描开销 */
const PROFILE_CACHE_TTL_MS = 30 * 1000;

/**
 * 仅读取文件末尾指定字节数的 UTF-8 文本，避免对超大 .jsonl 会话日志执行整文件读取
 * @param {string} filePath 文件绝对路径
 * @param {number} maxBytes 最大读取字节数
 * @returns {string} 文件末尾文本内容
 */
function readFileTailUtf8(filePath, maxBytes = SESSION_TAIL_READ_BYTES) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size <= 0) return '';
    const readLen = Math.min(stat.size, maxBytes);
    const startOffset = stat.size - readLen;
    const buffer = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buffer, 0, readLen, startOffset);
    const text = buffer.toString('utf8', 0, bytesRead);
    // 若从文件中间截断读取，丢弃首段可能不完整的半行，防止 JSON 解析报错
    if (startOffset > 0) {
      const firstNewline = text.indexOf('\n');
      return firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 从最近会话日志中提取最新的 5 小时用量（primary）与 7 天周用量（secondary）快照
 * @param {string} codexHome codex 配置根目录
 * @returns {object|null} 用量快照，未找到时返回 null
 */
function readLatestRateLimits(codexHome) {
  const candidates = [
    ...collectSessionJsonlFiles(path.join(codexHome, 'sessions')),
    ...collectSessionJsonlFiles(path.join(codexHome, 'archived_sessions')),
  ]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 10);

  const nowSec = Math.floor(Date.now() / 1000);

  for (const item of candidates) {
    try {
      const lines = readFileTailUtf8(item.filePath).split(/\r?\n/);
      // 从末尾倒序扫描，确保取到该会话里最新一条 rate_limits
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i];
        if (!line || !line.includes('rate_limits')) continue;
        const obj = JSON.parse(line);
        const rl = obj?.payload?.rate_limits || obj?.rate_limits;
        if (!rl || (!rl.primary && !rl.secondary)) continue;

        return {
          source: 'local',
          updatedAt: String(obj?.timestamp || new Date(item.mtimeMs).toISOString()),
          limitId: String(rl.limit_id || 'codex'),
          planType: String(rl.plan_type || ''),
          primary: normalizeRateWindow(rl.primary, nowSec),
          secondary: normalizeRateWindow(rl.secondary, nowSec),
          resetCreditsCount: 0,
        };
      }
    } catch {
      // 跳过损坏或正在写入的日志行
    }
  }

  return null;
}

/** 最近一次通过 app-server 拉取的云端实时用量缓存（避免高频轮询重复拉起子进程） */
let cachedLiveUsage = null;

/** 默认 codexHome 下的 codexProfile 短周期缓存（传入 customCodexHome 时不走缓存） */
let cachedDefaultProfile = null;
let cachedDefaultProfileAt = 0;

/** 将带时间戳的协议额度快照转换为指挥台用量，并让旧档案缓存失效，返回最新用量。 */
function rememberUsage({ result, updatedAt }) {
  const raw = result?.rateLimits || result?.rateLimitsByLimitId?.codex;
  if (!raw?.primary && !raw?.secondary) throw new Error('云端未返回有效额度');
  const nowSec = Math.floor(Date.now() / 1000);
  cachedLiveUsage = {
    source: 'live',
    updatedAt: new Date(updatedAt).toISOString(),
    limitId: String(raw.limitId || raw.limit_id || 'codex'),
    planType: String(raw.planType || raw.plan_type || ''),
    primary: normalizeRateWindow(raw.primary, nowSec),
    secondary: normalizeRateWindow(raw.secondary, nowSec),
    resetCreditsCount: Number(result.rateLimitResetCredits?.availableCount || 0),
  };
  cachedDefaultProfile = null;
  return cachedLiveUsage;
}

/** 在指定毫秒数内优先使用推送和热连接，依次回退一次性探测与本地会话，返回规范化用量。 */
export async function fetchLiveCodexRateLimits(timeoutMs = 15000) {
  const recent = getRecentRateLimits();
  if (recent) return rememberUsage(recent);
  try {
    const hot = await readHotRateLimits(Math.min(3000, timeoutMs));
    if (hot) return rememberUsage(hot);
  } catch { /* 热连接可能刚刚退出，继续使用兼容探测。 */ }

  let probe;
  try {
    // 旧 CLI 的一次性探测不附加 --stdio，也不创建常驻单例。
    probe = new AppServerClient(spawnCodex(['app-server'], { stdio: 'pipe' }));
    const deadline = Date.now() + timeoutMs;
    await probe.initialize(timeoutMs);
    const result = await probe.rpc('account/rateLimits/read', {}, Math.max(1, deadline - Date.now()));
    return rememberUsage({ result, updatedAt: Date.now() });
  } catch (err) {
    const local = readLatestRateLimits(resolveCodexHome());
    if (!local) throw err;
    cachedDefaultProfile = null;
    cachedLiveUsage = null;
    return local;
  } finally {
    probe?.close('一次性额度探测结束');
  }
}

/**
 * 汇总读取本机 Codex 默认模型、登录账号以及 5 小时/周用量（优先使用内存中的云端实时缓存，其次回退本地快照）
 * @param {string|undefined} customCodexHome 可选自定义 CODEX_HOME（用于测试）
 * @param {{ includeLocalUsage?: boolean }} [options] 读取选项；首屏极速模式可传 includeLocalUsage: false 跳过磁盘 .jsonl 扫盘
 * @returns {object} codexProfile 结构化对象
 */
export function readCodexProfile(customCodexHome, options = {}) {
  const includeLocalUsage = options.includeLocalUsage !== false;
  const useCache = !customCodexHome;
  const recent = useCache && getRecentRateLimits();
  // 推送到达后立即更新默认档案，不能把当前账号用量混入自定义目录。
  if (recent && recent.updatedAt > (Date.parse(cachedLiveUsage?.updatedAt) || 0)) rememberUsage(recent);
  if (useCache && cachedDefaultProfile && Date.now() - cachedDefaultProfileAt < PROFILE_CACHE_TTL_MS) {
    return { ...structuredClone(cachedDefaultProfile), usagePending: false };
  }

  const codexHome = resolveCodexHome(customCodexHome);
  const toml = readCodexConfigToml(codexHome);
  const account = readCodexAccount(codexHome);
  // 已有云端实时用量缓存时跳过全盘扫描 sessions/*.jsonl；快速模式下无热缓存则延迟由异步请求补拉
  const hasLiveCache = useCache && Boolean(cachedLiveUsage);
  const usage = hasLiveCache
    ? structuredClone(cachedLiveUsage)
    : includeLocalUsage
      ? readLatestRateLimits(codexHome)
      : null;
  const usagePending = !hasLiveCache && !includeLocalUsage;
  const availableModels = readAvailableModels(codexHome);

  // 若 auth.json 未给出套餐类型但 rate_limits 里有，则补全
  if (!account.planType && usage?.planType) {
    account.planType = usage.planType;
  }

  const profile = {
    defaultModel: toml.defaultModel,
    reasoningEffort: toml.reasoningEffort,
    serviceTier: toml.serviceTier,
    availableModels,
    account,
    usage,
    usagePending,
  };

  // 仅完整读取结果才写入默认档案缓存，避免快速模式的空用量污染后续完整查询
  if (useCache && !usagePending) {
    cachedDefaultProfile = structuredClone(profile);
    cachedDefaultProfileAt = Date.now();
  }

  return profile;
}
