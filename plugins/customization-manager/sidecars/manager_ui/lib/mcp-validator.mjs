/**
 * MCP 服务使用校验器（静态配置检查 + Stdio / Streamable HTTP 真实握手、工具枚举与试调用）。
 * 仅使用 Node.js 内置模块，不引入外部依赖。
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path';

const IS_WIN = process.platform === 'win32';
const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 2_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_STDERR_BYTES = 4096;
const MAX_TOOL_PAGES = 5;
const PROTOCOL_VERSION = '2024-11-05';

const PLACEHOLDER_RE = /^(your[_-]|<[^>]+>|replace[_-]|changeme|xxx+$|\.\.\.)/i;
const BEARER_PLACEHOLDER_RE = /^Bearer\s+(your[_-]|<[^>]+>|replace[_-]|changeme|xxx+)/i;

/**
 * 将超时时间限制在合理范围内
 * @param {number} rawTimeout 传入超时毫秒数
 * @returns {number} 合法的超时毫秒数
 */
function clampTimeout(rawTimeout) {
  const n = Number(rawTimeout);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(n)));
}

/**
 * 裁剪错误或日志输出，避免超长内容撑爆响应体
 * @param {string} text 原始文本
 * @param {number} maxBytes 最大字节数
 * @returns {string} 裁剪后的文本
 */
function tailText(text, maxBytes = MAX_STDERR_BYTES) {
  const s = String(text || '').trim();
  if (!s) return '';
  if (Buffer.byteLength(s, 'utf-8') <= maxBytes) return s;
  return `...(已截断前部)\n${s.slice(-maxBytes)}`;
}

/**
 * 检查路径是否为可执行文件（非目录）
 * @param {string} filePath 待检查文件路径
 * @returns {boolean} 是否存在且为文件
 */
function isRegularFile(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * 解析 Stdio 命令的可执行文件绝对路径（兼容 Windows PATHEXT 与 PATH 查找）
 * @param {string} command 命令名或路径
 * @param {Record<string, string>} extraEnv 服务自定义环境变量
 * @returns {string | null} 解析到的可执行文件路径，未找到返回 null
 */
export function resolveExecutable(command, extraEnv = {}) {
  const cmd = String(command || '').trim();
  if (!cmd) return null;

  const mergedEnv = { ...process.env, ...(extraEnv || {}) };
  const pathExts = IS_WIN
    ? String(mergedEnv.PATHEXT || '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .map((e) => e.trim())
        .filter(Boolean)
    : [''];

  // 包含路径分隔符时按相对/绝对路径直接检查，并兼容省略扩展名的情况
  if (cmd.includes('/') || cmd.includes('\\') || isAbsolute(cmd)) {
    const abs = resolve(cmd);
    if (isRegularFile(abs)) return abs;
    if (IS_WIN && !extname(abs)) {
      for (const ext of pathExts) {
        const candidate = `${abs}${ext.toLowerCase()}`;
        if (isRegularFile(candidate)) return candidate;
        const candidateUpper = `${abs}${ext.toUpperCase()}`;
        if (isRegularFile(candidateUpper)) return candidateUpper;
      }
    }
    return null;
  }

  const pathVar = mergedEnv.PATH || mergedEnv.Path || '';
  const dirs = pathVar.split(delimiter).map((d) => d.trim()).filter(Boolean);
  const hasExt = Boolean(extname(cmd));

  for (const dir of dirs) {
    const direct = join(dir, cmd);
    if (isRegularFile(direct)) return direct;
    if (IS_WIN && !hasExt) {
      for (const ext of pathExts) {
        const withLower = join(dir, `${cmd}${ext.toLowerCase()}`);
        if (isRegularFile(withLower)) return withLower;
        const withUpper = join(dir, `${cmd}${ext.toUpperCase()}`);
        if (isRegularFile(withUpper)) return withUpper;
      }
    }
  }

  return null;
}

/**
 * 规范化不同来源的 MCP 服务条目，兼容扫描项与前端草稿表单数据
 * @param {object} entry 原始 MCP 配置对象
 * @returns {object} 标准化后的服务配置
 */
export function normalizeMcpEntry(entry = {}) {
  const rawCfg = entry.rawConfig && typeof entry.rawConfig === 'object' ? entry.rawConfig : {};
  const url = String(entry.url || rawCfg.url || rawCfg.serverUrl || '').trim();
  const command = String(entry.command || rawCfg.command || '').trim();
  const transport = entry.transport === 'http' || (!command && url)
    ? 'http'
    : entry.transport === 'stdio' || command
      ? 'stdio'
      : 'http';

  const argsSource = Array.isArray(entry.args)
    ? entry.args
    : Array.isArray(rawCfg.args)
      ? rawCfg.args
      : [];

  return {
    id: entry.id || `${entry.scope || 'master'}:${entry.name || 'draft'}`,
    scope: entry.scope || 'master',
    name: String(entry.name || '').trim() || 'unnamed-mcp',
    transport,
    command,
    args: argsSource.map(String),
    env: entry.env && typeof entry.env === 'object' ? entry.env : (rawCfg.env || {}),
    url,
    headers: entry.headers && typeof entry.headers === 'object' ? entry.headers : (rawCfg.headers || {}),
    disabled: Boolean(entry.disabled ?? rawCfg.disabled),
  };
}

/**
 * 执行 MCP 配置静态校验（不启动进程或发起网络请求）
 * @param {object} rawEntry MCP 服务配置项
 * @returns {{ valid: boolean, hasWarnings: boolean, checks: Array<object>, resolvedCommand: string | null }} 静态校验结果
 */
export function validateMcpConfig(rawEntry) {
  const entry = normalizeMcpEntry(rawEntry);
  const checks = [];
  let valid = true;
  let resolvedCommand = null;

  if (entry.disabled) {
    checks.push({
      level: 'warn',
      code: 'server_disabled',
      message: '当前配置已标记 disabled: true，宿主客户端不会自动启用该服务',
    });
  }

  if (entry.transport === 'stdio') {
    if (!entry.command) {
      valid = false;
      checks.push({
        level: 'error',
        code: 'missing_command',
        message: 'Stdio 模式缺少 command 启动命令',
      });
    } else {
      resolvedCommand = resolveExecutable(entry.command, entry.env);
      if (!resolvedCommand) {
        valid = false;
        checks.push({
          level: 'error',
          code: 'command_not_found',
          message: `未在 PATH 或指定路径找到可执行命令：${entry.command}`,
        });
      } else {
        checks.push({
          level: 'ok',
          code: 'command_resolved',
          message: `命令已定位：${resolvedCommand}`,
        });
      }
    }

    // 检查环境变量是否存在占位符或空值
    for (const [k, v] of Object.entries(entry.env || {})) {
      const val = String(v ?? '').trim();
      if (!val) {
        checks.push({
          level: 'warn',
          code: 'empty_env',
          message: `环境变量 ${k} 为空，可能导致鉴权或运行失败`,
        });
      } else if (PLACEHOLDER_RE.test(val)) {
        checks.push({
          level: 'warn',
          code: 'placeholder_env',
          message: `环境变量 ${k} 疑似仍为占位符（${val}）`,
        });
      }
    }
  } else {
    if (!entry.url) {
      valid = false;
      checks.push({
        level: 'error',
        code: 'missing_url',
        message: 'Streamable HTTP 模式缺少端点 URL',
      });
    } else {
      let parsedUrl = null;
      try {
        parsedUrl = new URL(entry.url);
      } catch {
        parsedUrl = null;
      }
      if (!parsedUrl || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')) {
        valid = false;
        checks.push({
          level: 'error',
          code: 'invalid_url',
          message: `端点 URL 格式无效，需以 http:// 或 https:// 开头：${entry.url}`,
        });
      } else {
        checks.push({
          level: 'ok',
          code: 'url_valid',
          message: `端点格式有效（${parsedUrl.origin}${parsedUrl.pathname}）`,
        });
      }

      if (/\/sse(\?.*)?$/i.test(entry.url)) {
        checks.push({
          level: 'warn',
          code: 'legacy_sse_unsupported',
          message: 'URL 以 /sse 结尾：Antigravity 仅支持 Streamable HTTP（通常为 /mcp）',
        });
      }
    }

    // 检查请求头占位符
    for (const [k, v] of Object.entries(entry.headers || {})) {
      const val = String(v ?? '').trim();
      if (!val || PLACEHOLDER_RE.test(val) || BEARER_PLACEHOLDER_RE.test(val)) {
        checks.push({
          level: 'warn',
          code: 'placeholder_header',
          message: `请求头 ${k} 疑似未填写真实密钥或为空`,
        });
      }
    }
  }

  const hasWarnings = checks.some((c) => c.level === 'warn');
  return { valid, hasWarnings, checks, resolvedCommand };
}

/**
 * 清理结束 Stdio 子进程及其可能派生的进程树（Windows 下避免 cmd/npx 残留）
 * @param {import('node:child_process').ChildProcess} child 子进程实例
 */
function killChildProcessTree(child) {
  if (!child || child.killed) return;
  try {
    child.stdin?.end();
  } catch {
    // 忽略 stdin 关闭异常
  }

  try {
    child.kill('SIGTERM');
  } catch {
    // 忽略终止异常
  }

  if (IS_WIN && child.pid) {
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
        } catch {
          // 忽略强制清理异常
        }
      }
    }, 250).unref?.();
  } else {
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // 忽略强制清理异常
        }
      }
    }, 250).unref?.();
  }
}

/**
 * 解析 Stdio 输出流中的 JSON-RPC 2.0 消息，兼容 NDJSON 与 Content-Length 帧格式
 * @param {Buffer} buffer 当前累积缓冲区
 * @returns {{ messages: Array<object>, rest: Buffer, noiseLines: Array<string> }} 解析出的消息与剩余缓冲
 */
function parseStdioFrames(buffer) {
  const messages = [];
  const noiseLines = [];
  let buf = buffer;

  while (buf.length > 0) {
    const asText = buf.toString('utf-8');
    // 检查是否为 LSP 风格 Content-Length 头部帧
    if (/^Content-Length:\s*\d+/i.test(asText)) {
      const headerEnd = buf.indexOf('\r\n\r\n');
      const altHeaderEnd = buf.indexOf('\n\n');
      const sepLen = headerEnd !== -1 ? 4 : altHeaderEnd !== -1 ? 2 : 0;
      const idx = headerEnd !== -1 ? headerEnd : altHeaderEnd;
      if (idx === -1) break;

      const headerStr = buf.subarray(0, idx).toString('utf-8');
      const m = headerStr.match(/Content-Length:\s*(\d+)/i);
      if (!m) break;
      const contentLen = Number(m[1]);
      const bodyStart = idx + sepLen;
      if (buf.length < bodyStart + contentLen) break;

      const jsonStr = buf.subarray(bodyStart, bodyStart + contentLen).toString('utf-8');
      buf = buf.subarray(bodyStart + contentLen);
      try {
        messages.push(JSON.parse(jsonStr));
      } catch {
        noiseLines.push(jsonStr);
      }
      continue;
    }

    // 标准 MCP Stdio 使用按行分隔的 JSON-RPC
    const nlIdx = buf.indexOf('\n');
    if (nlIdx === -1) break;
    const rawLine = buf.subarray(0, nlIdx).toString('utf-8').replace(/\r$/, '').trim();
    buf = buf.subarray(nlIdx + 1);
    if (!rawLine) continue;
    try {
      const parsed = JSON.parse(rawLine);
      if (parsed && typeof parsed === 'object') {
        messages.push(parsed);
      }
    } catch {
      noiseLines.push(rawLine);
    }
  }

  return { messages, rest: buf, noiseLines };
}

/**
 * 通过 Stdio 传输协议对 MCP 服务执行握手、工具列表获取与可选工具试调用
 * @param {object} entry 标准化后的服务配置
 * @param {string} resolvedCommand 已解析的可执行路径
 * @param {object} options 校验参数（timeoutMs, toolCall）
 * @returns {Promise<object>} 协议探测结果
 */
async function probeStdioMcp(entry, resolvedCommand, options = {}) {
  const timeoutMs = clampTimeout(options.timeoutMs);
  const env = { ...process.env, ...(entry.env || {}) };
  const isBatchScript = IS_WIN && /\.(cmd|bat)$/i.test(resolvedCommand);
  const spawnCmd = isBatchScript ? (process.env.ComSpec || 'cmd.exe') : resolvedCommand;
  const spawnArgs = isBatchScript
    ? ['/d', '/s', '/c', resolvedCommand, ...(entry.args || [])]
    : [...(entry.args || [])];

  return new Promise((resolvePromise) => {
    let settled = false;
    let stdoutBuf = Buffer.alloc(0);
    let stderrText = '';
    const noiseLines = [];
    let nextId = 1;
    const pending = new Map();

    const child = spawn(spawnCmd, spawnArgs, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: `MCP 服务握手或响应超时（>${Math.round(timeoutMs / 1000)}s）`,
      });
    }, timeoutMs);

    function finish(payload) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const [, waiter] of pending) {
        waiter.reject(new Error(payload.error || 'MCP 会话已结束'));
      }
      pending.clear();
      killChildProcessTree(child);
      resolvePromise({
        ...payload,
        stderr: tailText(
          stderrText || (noiseLines.length ? `stdout 非 JSON 输出:\n${noiseLines.slice(-10).join('\n')}` : ''),
        ),
      });
    }

    function sendJsonRpc(msg) {
      if (!child.stdin.writable) {
        throw new Error('子进程 stdin 不可写');
      }
      child.stdin.write(`${JSON.stringify(msg)}\n`, 'utf-8');
    }

    function callMethod(method, params = {}) {
      const id = nextId++;
      return new Promise((res, rej) => {
        pending.set(id, { resolve: res, reject: rej });
        try {
          sendJsonRpc({ jsonrpc: '2.0', id, method, params });
        } catch (err) {
          pending.delete(id);
          rej(err);
        }
      });
    }

    child.stdout.on('data', (chunk) => {
      stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
      const parsed = parseStdioFrames(stdoutBuf);
      stdoutBuf = parsed.rest;
      if (parsed.noiseLines.length) {
        noiseLines.push(...parsed.noiseLines);
      }
      for (const msg of parsed.messages) {
        if (msg && msg.id != null && pending.has(msg.id)) {
          const waiter = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) {
            const errMsg = msg.error.message || JSON.stringify(msg.error);
            const err = new Error(errMsg);
            err.code = msg.error.code;
            waiter.reject(err);
          } else {
            waiter.resolve(msg.result);
          }
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrText += chunk.toString('utf-8');
      if (stderrText.length > MAX_STDERR_BYTES * 2) {
        stderrText = stderrText.slice(-MAX_STDERR_BYTES * 2);
      }
    });

    child.on('error', (err) => {
      finish({
        ok: false,
        error: `启动进程失败：${err.message}`,
      });
    });

    child.on('exit', (code, signal) => {
      if (!settled) {
        finish({
          ok: false,
          error: `MCP 进程提前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`,
        });
      }
    });

    // 按 MCP 标准生命周期执行 initialize -> initialized -> tools/list -> 可选 tools/call
    (async () => {
      const initRes = await callMethod('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'customization-manager', version: '1.0.0' },
      });

      sendJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' });

      const tools = [];
      let cursor = undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
        try {
          const listRes = await callMethod('tools/list', cursor ? { cursor } : {});
          if (Array.isArray(listRes?.tools)) {
            tools.push(...listRes.tools);
          }
          if (!listRes?.nextCursor) break;
          cursor = listRes.nextCursor;
        } catch (err) {
          // 部分仅提供 resources/prompts 的服务未实现 tools/list（-32601），不视为握手失败
          if (err && err.code === -32601) {
            break;
          }
          throw err;
        }
      }

      let toolCallResult = null;
      if (options.toolCall?.name) {
        const callStart = Date.now();
        try {
          const res = await callMethod('tools/call', {
            name: options.toolCall.name,
            arguments: options.toolCall.arguments || {},
          });
          toolCallResult = {
            ok: !res?.isError,
            toolName: options.toolCall.name,
            arguments: options.toolCall.arguments || {},
            isError: Boolean(res?.isError),
            content: Array.isArray(res?.content) ? res.content : [],
            raw: res,
            latencyMs: Date.now() - callStart,
            error: res?.isError ? '工具返回 isError: true' : null,
          };
        } catch (err) {
          toolCallResult = {
            ok: false,
            toolName: options.toolCall.name,
            arguments: options.toolCall.arguments || {},
            isError: true,
            content: [],
            raw: null,
            latencyMs: Date.now() - callStart,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      finish({
        ok: true,
        serverInfo: initRes?.serverInfo || null,
        protocolVersion: initRes?.protocolVersion || null,
        capabilities: initRes?.capabilities || null,
        tools,
        toolCallResult,
      });
    })().catch((err) => {
      finish({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  });
}

/**
 * 从 SSE 文本流中提取 JSON-RPC 响应对象
 * @param {string} sseText SSE 响应文本
 * @param {number|string} expectedId 期望匹配的 JSON-RPC id
 * @returns {object | null} 解析出的 JSON-RPC 响应
 */
function parseSseJsonRpc(sseText, expectedId) {
  const events = String(sseText || '').split(/\r?\n\r?\n/);
  let fallback = null;
  for (const ev of events) {
    const dataLines = ev
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter((line) => line && line !== '[DONE]');
    if (!dataLines.length) continue;
    try {
      const parsed = JSON.parse(dataLines.join('\n'));
      fallback = parsed;
      if (expectedId != null && parsed?.id === expectedId) {
        return parsed;
      }
    } catch {
      // 忽略非 JSON 事件载荷
    }
  }
  return fallback;
}

/**
 * 向 Streamable HTTP MCP 端点发送单次 JSON-RPC 请求或通知
 * @param {object} ctx 请求上下文
 * @param {object} payload JSON-RPC 载荷
 * @returns {Promise<{ response: object | null, sessionId: string }>} 解析后的响应与会话 ID
 */
async function sendHttpJsonRpc(ctx, payload) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...(ctx.headers || {}),
  };
  if (ctx.sessionId) {
    headers['Mcp-Session-Id'] = ctx.sessionId;
  }

  const res = await fetch(ctx.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: ctx.signal,
  });

  const nextSessionId = res.headers.get('mcp-session-id') || ctx.sessionId || '';
  if (!res.ok) {
    const errText = tailText(await res.text().catch(() => ''), 1024);
    throw new Error(`HTTP ${res.status} ${res.statusText}${errText ? `: ${errText}` : ''}`);
  }

  // 通知消息允许服务端返回 202/204 空响应体
  if (payload.id == null) {
    return { response: null, sessionId: nextSessionId };
  }

  const contentType = String(res.headers.get('content-type') || '').toLowerCase();
  const text = await res.text();
  if (!text.trim()) {
    throw new Error('HTTP 响应体为空，未返回 JSON-RPC 结果');
  }

  let msg = null;
  if (contentType.includes('text/event-stream') || /^\s*(event:|data:)/m.test(text)) {
    msg = parseSseJsonRpc(text, payload.id);
  } else {
    const parsed = JSON.parse(text);
    msg = Array.isArray(parsed)
      ? parsed.find((item) => item?.id === payload.id) || parsed[0]
      : parsed;
  }

  if (!msg || typeof msg !== 'object') {
    throw new Error('无法从 HTTP 响应中解析 JSON-RPC 消息');
  }
  if (msg.error) {
    const err = new Error(msg.error.message || JSON.stringify(msg.error));
    err.code = msg.error.code;
    throw err;
  }

  return { response: msg, sessionId: nextSessionId };
}

/**
 * 通过 Streamable HTTP 传输协议对 MCP 服务执行握手、工具列表获取与可选工具试调用
 * @param {object} entry 标准化后的服务配置
 * @param {object} options 校验参数（timeoutMs, toolCall）
 * @returns {Promise<object>} 协议探测结果
 */
async function probeHttpMcp(entry, options = {}) {
  const timeoutMs = clampTimeout(options.timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const ctx = {
    url: entry.url,
    headers: entry.headers || {},
    sessionId: '',
    signal: controller.signal,
  };

  let nextId = 1;
  try {
    const initCall = await sendHttpJsonRpc(ctx, {
      jsonrpc: '2.0',
      id: nextId++,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'customization-manager', version: '1.0.0' },
      },
    });
    ctx.sessionId = initCall.sessionId;
    const initRes = initCall.response?.result || {};

    await sendHttpJsonRpc(ctx, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }).catch(() => {
      // 部分简版 HTTP 服务不接受无 id 通知，忽略通知错误以继续探测 tools/list
    });

    const tools = [];
    let cursor = undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      try {
        const listCall = await sendHttpJsonRpc(ctx, {
          jsonrpc: '2.0',
          id: nextId++,
          method: 'tools/list',
          params: cursor ? { cursor } : {},
        });
        ctx.sessionId = listCall.sessionId;
        const listRes = listCall.response?.result || {};
        if (Array.isArray(listRes.tools)) {
          tools.push(...listRes.tools);
        }
        if (!listRes.nextCursor) break;
        cursor = listRes.nextCursor;
      } catch (err) {
        if (err && err.code === -32601) break;
        throw err;
      }
    }

    let toolCallResult = null;
    if (options.toolCall?.name) {
      const callStart = Date.now();
      try {
        const callRes = await sendHttpJsonRpc(ctx, {
          jsonrpc: '2.0',
          id: nextId++,
          method: 'tools/call',
          params: {
            name: options.toolCall.name,
            arguments: options.toolCall.arguments || {},
          },
        });
        const res = callRes.response?.result || {};
        toolCallResult = {
          ok: !res?.isError,
          toolName: options.toolCall.name,
          arguments: options.toolCall.arguments || {},
          isError: Boolean(res?.isError),
          content: Array.isArray(res?.content) ? res.content : [],
          raw: res,
          latencyMs: Date.now() - callStart,
          error: res?.isError ? '工具返回 isError: true' : null,
        };
      } catch (err) {
        toolCallResult = {
          ok: false,
          toolName: options.toolCall.name,
          arguments: options.toolCall.arguments || {},
          isError: true,
          content: [],
          raw: null,
          latencyMs: Date.now() - callStart,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // 礼貌通知服务端关闭会话（短暂等待以保证会话清理发出，超时则直接忽略）
    if (ctx.sessionId) {
      await fetch(ctx.url, {
        method: 'DELETE',
        headers: { ...(ctx.headers || {}), 'Mcp-Session-Id': ctx.sessionId },
        signal: AbortSignal.timeout(800),
      }).catch(() => {});
    }

    return {
      ok: true,
      serverInfo: initRes.serverInfo || null,
      protocolVersion: initRes.protocolVersion || null,
      capabilities: initRes.capabilities || null,
      tools,
      toolCallResult,
      stderr: '',
    };
  } catch (err) {
    const isAbort = err && (err.name === 'AbortError' || controller.signal.aborted);
    return {
      ok: false,
      error: isAbort
        ? `远程 HTTP 请求超时（>${Math.round(timeoutMs / 1000)}s）`
        : (err instanceof Error ? err.message : String(err)),
      stderr: '',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 对单个 MCP 服务执行完整使用校验（静态检查 + 实时协议握手 + 工具枚举 + 可选试调用）
 * @param {object} rawEntry MCP 服务配置
 * @param {object} options 校验选项（timeoutMs, toolCall, skipLiveIfDisabled）
 * @returns {Promise<object>} 结构化校验报告
 */
export async function verifyMcpServer(rawEntry, options = {}) {
  const startedAt = Date.now();
  const entry = normalizeMcpEntry(rawEntry);
  const staticCheck = validateMcpConfig(entry);
  const checkedAt = new Date().toISOString();

  // 静态关键配置缺失时直接返回失败，避免无意义等待
  if (!staticCheck.valid) {
    const firstErr = staticCheck.checks.find((c) => c.level === 'error')?.message || '配置校验未通过';
    return {
      ok: false,
      status: 'fail',
      id: entry.id,
      scope: entry.scope,
      name: entry.name,
      transport: entry.transport,
      disabled: entry.disabled,
      latencyMs: Date.now() - startedAt,
      checkedAt,
      staticCheck,
      serverInfo: null,
      protocolVersion: null,
      capabilities: null,
      tools: [],
      toolCount: 0,
      toolCallResult: null,
      stderr: '',
      error: firstErr,
    };
  }

  // 批量校验模式下，已停用的服务仅做静态检查并标注跳过实时连接
  if (options.skipLiveIfDisabled && entry.disabled) {
    return {
      ok: true,
      status: 'disabled',
      id: entry.id,
      scope: entry.scope,
      name: entry.name,
      transport: entry.transport,
      disabled: true,
      latencyMs: Date.now() - startedAt,
      checkedAt,
      staticCheck,
      serverInfo: null,
      protocolVersion: null,
      capabilities: null,
      tools: [],
      toolCount: 0,
      toolCallResult: null,
      stderr: '',
      error: null,
    };
  }

  const probe = entry.transport === 'stdio'
    ? await probeStdioMcp(entry, staticCheck.resolvedCommand, options)
    : await probeHttpMcp(entry, options);

  const latencyMs = Date.now() - startedAt;
  const tools = Array.isArray(probe.tools) ? probe.tools.map((t) => ({
    name: t.name || '',
    description: t.description || '',
    inputSchema: t.inputSchema || { type: 'object', properties: {} },
  })) : [];

  const status = !probe.ok
    ? 'fail'
    : (staticCheck.hasWarnings || tools.length === 0)
      ? 'warn'
      : 'ok';

  return {
    ok: probe.ok,
    status,
    id: entry.id,
    scope: entry.scope,
    name: entry.name,
    transport: entry.transport,
    disabled: entry.disabled,
    latencyMs,
    checkedAt,
    staticCheck,
    serverInfo: probe.serverInfo || null,
    protocolVersion: probe.protocolVersion || null,
    capabilities: probe.capabilities || null,
    tools,
    toolCount: tools.length,
    toolCallResult: probe.toolCallResult || null,
    stderr: probe.stderr || '',
    error: probe.ok ? null : (probe.error || 'MCP 服务校验失败'),
  };
}

/**
 * 并发受限地批量校验多个 MCP 服务配置
 * @param {Array<object>} entries MCP 服务列表
 * @param {object} options 校验选项（concurrency, timeoutMs, includeDisabled）
 * @returns {Promise<Array<object>>} 各服务的校验结果数组
 */
export async function verifyAllMcpServers(entries = [], options = {}) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return [];

  const concurrency = Math.max(1, Math.min(5, Number(options.concurrency) || 3));
  const results = new Array(list.length);
  let cursor = 0;

  async function worker() {
    while (cursor < list.length) {
      const idx = cursor++;
      results[idx] = await verifyMcpServer(list[idx], {
        timeoutMs: options.timeoutMs,
        skipLiveIfDisabled: !options.includeDisabled,
      });
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, () => worker()));
  return results;
}
