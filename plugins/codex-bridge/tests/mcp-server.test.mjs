import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildCodexArgs,
  captureGitCheckpoint,
  detectEphemeralSupport,
  detectSlimRuntimeSupport,
  executeCodexTask,
  parseCodexJsonlLine,
  quoteCmdArg,
  resolveEffectiveIdleTimeoutMs,
  resetRuntimeSupportCache,
  rollbackCodexJob,
  validateSafeToken,
} from '../server/codex-runner.mjs';
import { readCodexProfile } from '../server/codex-account.mjs';
import { JobStore, normalizeProjectPath } from '../server/job-store.mjs';
import { listAvailableSkills, resolveSkillsPromptBlock } from '../server/skill-resolver.mjs';
import {
  hasCodexGlobalAgentsMd,
  parseRuleFrontmatter,
  resolveRulesPromptBlock,
} from '../server/rule-resolver.mjs';
import { ConfigStore, clampIdleTimeout } from '../server/config-store.mjs';
import {
  SCHEMA_PRESETS,
  buildSchemaPromptBlock,
  extractStructuredJson,
  resolveOutputSchema,
} from '../server/schema-presets.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const SERVER_ENTRY = path.join(PLUGIN_ROOT, 'server', 'index.mjs');

/**
 * 在隔离目录生成本地 CLI 替身，记录帮助探测和执行参数，不调用模型或用户账号。
 * @param {string} dir 临时目录
 * @returns {object} 用于启动 MCP 服务或直接测试能力探测的环境变量
 */
function createFixtureCli(dir) {
  const script = path.join(dir, 'fixture.mjs');
  fs.writeFileSync(script, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const args = process.argv.slice(2);
const home = process.env.CODEX_HOME;
fs.appendFileSync(path.join(home, 'calls.jsonl'), JSON.stringify(args) + '\\n');
if (args[0] === 'app-server') {
  // 按真实请求顺序应答，协议方法错误时拒绝返回用量。
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    if (method === 'initialize') console.log(JSON.stringify({ id, result: {} }));
    if (method === 'account/rateLimits/read') {
      const rateLimits = { primary: { usedPercent: 12 }, secondary: { usedPercent: 34 } };
      console.log(JSON.stringify({ id, result: { rateLimits } }));
      break;
    }
  }
} else if (args.includes('--help')) {
  console.log('  -c, --config <key=value>');
  if (!fs.existsSync(path.join(home, 'legacy'))) {
    console.log('  --disable <FEATURE>\\n  --output-schema <FILE>');
    console.log(args[0] === 'review' ? '  Persists even with --ephemeral.' : '  --ephemeral');
  }
} else {
  // 从标准输入接收同一份提示词，以验证回退时未丢失原任务或重复运行真实写入。
  let prompt = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) prompt += chunk;
  if (prompt === 'retry' && args.includes('--disable')) {
    console.error("error: unexpected argument '--disable' found");
    process.exitCode = 2;
  } else if (prompt === 'fail') {
    console.error('业务失败');
    process.exitCode = 1;
  } else if (args[0] === 'review') {
    console.log('审查结束');
  } else {
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'test-thread' }));
    if (prompt === 'slow') await new Promise((resolve) => setTimeout(resolve, 1600));
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '完成-' + prompt } }));
  }
}
`, { mode: 0o755 });
  let binary = script;
  if (process.platform === 'win32') {
    // 与实际 codex.cmd 走同一参数转义路径。
    binary = path.join(dir, 'codex.cmd');
    fs.writeFileSync(binary, '@echo off\r\n"' + process.execPath + '" "%~dp0fixture.mjs" %*\r\n');
  }
  return { CODEX_HOME: dir, CODEX_CLI_PATH: binary };
}

/**
 * 获取 CLI 替身记录的调用序列。
 * @param {string} dir 临时目录
 * @returns {string[][]} 每次调用的参数列表
 */
function readFixtureCalls(dir) {
  return fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
}

/**
 * 启动一个隔离数据目录的 MCP Server 测试客户端
 * @param {string} dataDir 临时数据目录
 * @param {object} env 覆盖子进程环境变量，以便使用隔离的 CLI
 * @returns {{ request: (method: string, params?: object) => Promise<any>, close: () => void }} 客户端句柄
 */
function createMcpTestClient(dataDir, env = {}) {
  const child = spawn(process.execPath, [SERVER_ENTRY, `--data-dir=${dataDir}`], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = new Map();
  let nextId = 1;

  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    const handler = pending.get(msg.id);
    if (handler) {
      pending.delete(msg.id);
      handler(msg);
    }
  });

  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP 请求超时: ${method}`));
      }, 25000);

      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const close = () => {
    rl.close();
    child.kill();
  };

  return { request, close };
}

/**
 * 创建隔离的 MCP 测试环境，退出时关闭服务并回收临时 CLI 和数据目录。
 * @param {object} t 测试上下文
 * @returns {object} 临时目录和发起工具调用的函数
 */
function createRuntimeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-runtime-'));
  const client = createMcpTestClient(dir, createFixtureCli(dir));
  t.after(() => {
    client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  /**
   * 通过标准 MCP 请求执行工具，默认关闭规则注入以便精确验证提示词。
   * @param {string} name 工具名称
   * @param {object} args 本次调用参数
   * @returns {Promise<object>} 工具响应
   */
  async function call(name, args) {
    const defaults = ['codex_exec', 'codex_review', 'codex_resume'].includes(name)
      ? { cwd: dir, inject_rules: false, sandbox: 'read-only' } : {};
    const response = await client.request('tools/call', { name, arguments: { ...defaults, ...args } });
    assert.equal(response.error, undefined);
    return response.result;
  }
  return { dir, call };
}

test('精简与临时会话共享探测缓存，重置后旧 CLI 使用标准参数', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-probe-'));
  const env = createFixtureCli(dir);
  const original = process.env.CODEX_CLI_PATH;
  process.env.CODEX_CLI_PATH = env.CODEX_CLI_PATH;
  t.after(() => {
    resetRuntimeSupportCache();
    if (original === undefined) delete process.env.CODEX_CLI_PATH;
    else process.env.CODEX_CLI_PATH = original;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // CLI 替身通过自身目录识别用户配置，防止使用真实的桌面端配置。
  const oldHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = dir;
  t.after(() => {
    if (oldHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = oldHome;
  });
  assert.deepEqual(await Promise.all([detectSlimRuntimeSupport(), detectEphemeralSupport()]), [true, true]);
  assert.equal(readFixtureCalls(dir).length, 1);
  fs.writeFileSync(path.join(dir, 'legacy'), '');
  assert.equal(await detectSlimRuntimeSupport(), true);
  resetRuntimeSupportCache();
  const job = await executeCodexTask({
    cwd: dir, sandbox: 'read-only', prompt: 'legacy', ephemeral: true,
  }, new JobStore(dir));
  assert.equal(job.status, 'completed');
  assert.equal(job.slimFallback, true);
  assert.equal(job.slimRuntime, false);
  assert.equal(job.ephemeral, false);
  const calls = readFixtureCalls(dir);
  assert.equal(calls.length, 3);
  assert.ok(!calls.at(-1).includes('--disable'));
  assert.ok(!calls.at(-1).includes('--ephemeral'));
});

test('默认精简参数只屏蔽安全 MCP 名称，单次覆盖和全局临时模式按子命令生效', async (t) => {
  const { dir, call } = createRuntimeFixture(t);
  const config = '[mcp_servers.local-1]\n[mcp_servers."quoted_name"] # 注释\n' +
    '[mcp_servers.local-1.env]\n[mcp_servers."bad&name"]\n[other]\n';
  fs.writeFileSync(path.join(dir, 'config.toml'), config);
  const fast = await call('codex_exec', { prompt: 'fast', reasoning_effort: 'ultra' });
  const { job } = fast.structuredContent;
  assert.equal(job.status, 'completed', fast.content[0].text);
  assert.equal(job.lastMessage, '完成-fast');
  assert.equal(job.slimRuntime, true);
  assert.equal(job.handoffToBackground, false);
  assert.equal(job.ephemeral, false);
  assert.match(fast.content[0].text, /精简模式/);
  const args = readFixtureCalls(dir).at(-1);
  assert.ok(!args.includes('--ephemeral'));
  assert.deepEqual(args.filter((arg, i) => args[i - 1] === '--disable'), ['memories', 'plugins']);
  assert.deepEqual(args.filter((arg, i) => args[i - 1] === '-c').map((arg) => arg.replace(/"/g, '')), [
    'model_verbosity=low', 'memories.generate_memories=false', 'memories.use_memories=false',
    'mcp_servers.local-1.enabled=false', 'mcp_servers.quoted_name.enabled=false', 'model_reasoning_effort=ultra',
  ]);
  assert.equal(fs.readFileSync(path.join(dir, 'config.toml'), 'utf8'), config);

  const once = await call('codex_exec', { prompt: 'once', slim_runtime: false, ephemeral: true });
  assert.equal(once.structuredContent.job.ephemeral, true);
  assert.match(once.content[0].text, /不可续聊/);
  const plainArgs = readFixtureCalls(dir).at(-1);
  assert.ok(plainArgs.includes('--ephemeral'));
  assert.ok(!plainArgs.includes('--disable') && !plainArgs.includes('model_verbosity=low'));

  await call('app_save_config', { config: { slimRuntime: false, ephemeral: true } });
  const inherited = await call('codex_exec', { prompt: 'inherit' });
  assert.equal(inherited.structuredContent.job.ephemeral, true);
  assert.equal(inherited.structuredContent.job.slimRuntime, false);
  // review 帮助正文提到临时模式但未提供该选项，resume 则一律禁止临时会话。
  for (const name of ['codex_review', 'codex_resume']) {
    const result = await call(name, { prompt: 'next', thread_id: job.threadId, slim_runtime: true });
    assert.equal(result.structuredContent.status, 'completed', result.content[0].text);
    assert.equal(result.structuredContent.job.ephemeral, false);
    const actual = readFixtureCalls(dir).at(-1);
    assert.ok(actual.includes('--disable'));
    assert.ok(!actual.includes('--ephemeral'));
  }
});

test('同步返回成功或失败后，PreInvocation 不再重复提醒', async (t) => {
  const { dir, call } = createRuntimeFixture(t);
  // 显式启用通知，并用同一对话调用真实 Hook，避免配置缺失导致测试误通过。
  await call('app_save_config', { config: { enableHooks: true } });
  for (const [prompt, status] of [['fast', 'completed'], ['fail', 'failed']]) {
    const result = await call('codex_exec', { prompt, sync_wait_sec: 5, conversation_id: 'conv-1' });
    const { job } = result.structuredContent;
    assert.equal(job.status, status);
    assert.equal(job.conversationId, 'conv-1');
    assert.equal(job.ackedStatus, status);
  }
  const hook = spawnSync(process.execPath, [fileURLToPath(new URL('../hooks/codex-bridge-hook.mjs', import.meta.url))], {
    env: { ...process.env, CODEX_BRIDGE_DATA_DIR: dir },
    input: JSON.stringify({ hook_event_name: 'PreInvocation', conversation_id: 'conv-1' }),
    encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  assert.equal(hook.status, 0, hook.stderr);
  assert.deepEqual(JSON.parse(hook.stdout), {});
});

test('仅精简参数不兼容时原任务回退一次，后续调用沿用回退缓存', async (t) => {
  const { dir, call } = createRuntimeFixture(t);
  const failure = await call('codex_exec', { prompt: 'fail' });
  assert.equal(failure.structuredContent.status, 'failed');
  assert.equal(failure.structuredContent.job.slimFallback, false);
  assert.equal(readFixtureCalls(dir).length, 2);
  const result = await call('codex_exec', { prompt: 'retry', ephemeral: true });
  const { job } = result.structuredContent;
  assert.equal(job.status, 'completed', result.content[0].text);
  assert.equal(job.lastMessage, '完成-retry');
  assert.equal(job.slimFallback, true);
  assert.equal(job.slimRuntime, false);
  assert.equal(job.ephemeral, true);
  // 生命周期事件也含有回退提示，必须直接验证首次重试的运行时摘要。
  assert.match(result.content[0].text, /标准模式（精简启动已回退）/);
  const calls = readFixtureCalls(dir);
  assert.equal(calls.length, 4);
  assert.ok(calls[2].includes('--disable'));
  assert.ok(!calls[3].includes('--disable'));
  assert.ok(calls[3].includes('--ephemeral'));
  assert.equal(calls[2][calls[2].indexOf('-o') + 1], calls[3][calls[3].indexOf('-o') + 1]);
  const next = await call('codex_exec', { prompt: 'retry' });
  assert.equal(next.structuredContent.job.slimFallback, true);
  assert.equal(readFixtureCalls(dir).length, 5);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'jobs.json'), 'utf8')).length, 3);
});

test('同步软超时保留进程和最新事件，后台完成后读取同一任务并消警', async (t) => {
  const { dir, call } = createRuntimeFixture(t);
  const result = await call('codex_exec', { prompt: 'slow', sync_wait_sec: 1, conversation_id: 'conv-1' });
  const data = result.structuredContent;
  assert.equal(data.status, 'running', result.content[0].text);
  assert.equal(data.handoffToBackground, true);
  assert.equal(data.job_id, data.job.id);
  assert.ok(data.elapsedSec >= 1);
  assert.equal(data.latestEvent.title, '已建立 Codex 会话');
  assert.match(result.content[0].text, /转入后台[\s\S]*最新进度[\s\S]*test-thread/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'jobs.json'), 'utf8'))[0].handoffToBackground, true);
  const done = await call('codex_job_status', { job_id: data.job_id, wait_sec: 5 });
  const { job } = done.structuredContent;
  assert.equal(job.status, 'completed');
  assert.equal(job.id, data.job_id);
  assert.equal(job.lastMessage, '完成-slow');
  assert.equal(job.ackedStatus, 'completed');
  assert.equal(job.handoffToBackground, true);
  assert.equal(readFixtureCalls(dir).length, 2);
});

test('显式后台或零等待立即返回，不误标为超时交接', async (t) => {
  const { call } = createRuntimeFixture(t);
  await call('app_save_config', { config: { defaultSyncWaitSec: 0 } });
  for (const options of [{ background: true, sync_wait_sec: 90 }, { sync_wait_sec: 0 }, {}]) {
    const result = await call('codex_exec', { prompt: 'fast', ...options });
    const data = result.structuredContent;
    assert.equal(data.status, 'running');
    assert.equal(data.handoffToBackground, false);
    const done = await call('codex_job_status', { job_id: data.job_id, wait_sec: 5 });
    assert.equal(done.structuredContent.job.status, 'completed');
  }
});

test('parseCodexJsonlLine 应准确提取 threadId、命令执行、改动文件与最终回复', () => {
  const started = parseCodexJsonlLine(
    JSON.stringify({ type: 'thread.started', thread_id: 'thr_abc123' }),
  );
  assert.equal(started.threadId, 'thr_abc123');
  assert.equal(started.event.type, 'lifecycle');

  const cmd = parseCodexJsonlLine(
    JSON.stringify({
      type: 'item.completed',
      item: { type: 'command_execution', command: 'npm test' },
    }),
  );
  assert.deepEqual(cmd.commandsRun, ['npm test']);
  assert.equal(cmd.event.type, 'command');

  const fileChange = parseCodexJsonlLine(
    JSON.stringify({
      type: 'item.completed',
      item: {
        type: 'file_change',
        changes: [{ path: 'src/app.ts' }, { path: 'src/utils.ts' }],
      },
    }),
  );
  assert.deepEqual(fileChange.changedFiles, ['src/app.ts', 'src/utils.ts']);

  const reply = parseCodexJsonlLine(
    JSON.stringify({
      type: 'item.completed',
      item: { type: 'agent_message', text: '全部测试已通过。' },
    }),
  );
  assert.equal(reply.lastMessage, '全部测试已通过。');
});

test('buildCodexArgs 应正确构造 exec / resume / review 参数并强制 stdin 传参', () => {
  const execArgs = buildCodexArgs({
    kind: 'exec',
    cwd: 'C:\\repo',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'high',
    sandbox: 'workspace-write',
    worktree: true,
    skipGitRepoCheck: true,
    lastMsgFile: 'C:\\tmp\\last.txt',
    hasPrompt: true,
  });
  assert.deepEqual(execArgs, [
    'exec',
    '--json',
    '--sandbox',
    'workspace-write',
    '-C',
    'C:\\repo',
    '-m',
    'gpt-5.3-codex',
    '-c',
    'model_reasoning_effort="high"',
    '--worktree',
    '--skip-git-repo-check',
    '-o',
    'C:\\tmp\\last.txt',
    '-',
  ]);

  const resumeArgs = buildCodexArgs({
    kind: 'resume',
    cwd: 'C:\\repo',
    threadId: 'thr_999',
    sandbox: 'workspace-write',
    lastMsgFile: 'C:\\tmp\\last.txt',
    hasPrompt: true,
  });
  // 沙箱覆盖必须位于会话编号之前，且只读续聊不能获得写权限。
  assert.deepEqual(resumeArgs, ['exec', 'resume', '--json', '-c', 'sandbox_mode="workspace-write"',
    '-o', 'C:\\tmp\\last.txt', 'thr_999', '-']);
  assert.deepEqual(buildCodexArgs({ kind: 'resume', sandbox: 'read-only', useLast: true }),
    ['exec', 'resume', '--json', '--last', '-']);
});

test('MCP Server 协议握手、双入口元数据、UI 资源、配置持久化与安全护栏端到端验证', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-test-'));
  const client = createMcpTestClient(tmpDataDir);

  try {
    // 1. initialize
    const initRes = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(initRes.result.serverInfo.name, 'codex-bridge');
    assert.ok(initRes.result.capabilities.tools);
    assert.ok(initRes.result.capabilities.resources);

    // 2. tools/list 校验双入口与可见性分层
    const toolsRes = await client.request('tools/list');
    const tools = toolsRes.result.tools;
    assert.equal(tools.length, 12);
    assert.ok(tools.some((t) => t.name === 'codex_job_rollback'));

    const consoleTool = tools.find((t) => t.name === 'open_codex_console');
    assert.equal(consoleTool._meta.ui.resourceUri, 'ui://codex-bridge/app.html');
    const entryTypes = consoleTool._meta['com.google.antigravity/ui'].entrypoints.map((e) => e.type);
    assert.deepEqual(entryTypes, ['aux_pane', 'global']);

    const saveCfgTool = tools.find((t) => t.name === 'app_save_config');
    assert.deepEqual(saveCfgTool._meta.ui.visibility, ['app']);

    // 3. resources/list 与 resources/read 校验单文件 MCP App HTML
    const listRes = await client.request('resources/list');
    assert.equal(listRes.result.resources[0].uri, 'ui://codex-bridge/app.html');
    assert.equal(listRes.result.resources[0].mimeType, 'text/html;profile=mcp-app');

    const readRes = await client.request('resources/read', { uri: 'ui://codex-bridge/app.html' });
    const html = readRes.result.contents[0].text;
    assert.ok(html.includes('Codex 指挥台'));
    assert.ok(html.length > 1000, '构建后的单文件 HTML 不应为空占位页');

    // 4. 配置持久化读写
    const saveRes = await client.request('tools/call', {
      name: 'app_save_config',
      arguments: {
        config: {
          defaultModel: 'gpt-5.3-codex',
          defaultSandbox: 'read-only',
          defaultTimeoutSec: 420,
        },
      },
    });
    assert.equal(saveRes.result.structuredContent.config.defaultModel, 'gpt-5.3-codex');
    assert.equal(saveRes.result.structuredContent.config.defaultSandbox, 'read-only');

    // 5. 安全护栏：拒绝危险沙箱参数
    const dangerRes = await client.request('tools/call', {
      name: 'codex_exec',
      arguments: {
        cwd: tmpDataDir,
        prompt: 'test',
        sandbox: 'danger-full-access',
      },
    });
    assert.equal(dangerRes.result.isError, true);
    assert.match(dangerRes.result.content[0].text, /不允许的沙箱模式/);

    // 6. 真实调用 codex_doctor 冒烟测试
    const doctorRes = await client.request('tools/call', {
      name: 'codex_doctor',
      arguments: {},
    });
    assert.equal(doctorRes.result.structuredContent.installed, true);
    assert.match(doctorRes.result.structuredContent.version, /codex-cli/i);

    // 7. app_get_dashboard_state 应包含本机 codexProfile（默认模型、账号与用量结构）
    const dashRes = await client.request('tools/call', {
      name: 'app_get_dashboard_state',
      arguments: {},
    });
    assert.ok(dashRes.result.structuredContent.codexProfile);
    assert.equal(typeof dashRes.result.structuredContent.codexProfile.defaultModel, 'string');

    // 8. 默认通过本地 app-server 验证用量协议，显式开启联调时保留真实云端检查。
    const useLive = process.env.CODEX_BRIDGE_TEST_LIVE === '1';
    const usageClient = useLive ? client : createMcpTestClient(tmpDataDir, createFixtureCli(tmpDataDir));
    let liveRes;
    try {
      liveRes = await usageClient.request('tools/call', { name: 'app_refresh_usage', arguments: {} });
    } finally {
      if (!useLive) usageClient.close();
    }
    assert.equal(liveRes.result.isError, undefined);
    assert.equal(liveRes.result.structuredContent.codexProfile.usage.source, 'live');
    if (!useLive) {
      assert.equal(liveRes.result.structuredContent.codexProfile.usage.primary.usedPercent, 12);
      assert.equal(liveRes.result.structuredContent.codexProfile.usage.secondary.usedPercent, 34);
    }
    assert.equal(typeof liveRes.result.structuredContent.codexProfile.usage.primary.usedPercent, 'number');
    assert.equal(typeof liveRes.result.structuredContent.codexProfile.usage.secondary.usedPercent, 'number');
  } finally {
    client.close();
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test('readCodexProfile 应安全解析默认模型、登录账号与 5h/周用量且不泄露敏感 token', () => {
  const tmpCodex = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-mock-'));
  try {
    fs.writeFileSync(
      path.join(tmpCodex, 'config.toml'),
      'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "high"\n[desktop]\nmodel = "should-ignore"\n',
      'utf8',
    );
    const fakePayload = Buffer.from(
      JSON.stringify({
        email: 'dev@example.com',
        name: 'Dev User',
        'https://api.openai.com/auth': {
          chatgpt_plan_type: 'plus',
          chatgpt_subscription_active_until: '2026-12-31T00:00:00Z',
        },
      }),
    ).toString('base64url');
    fs.writeFileSync(
      path.join(tmpCodex, 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          access_token: 'SECRET_ACCESS_TOKEN_DO_NOT_LEAK',
          id_token: `hdr.${fakePayload}.sig`,
        },
      }),
      'utf8',
    );
    const sessDir = path.join(tmpCodex, 'sessions', '2026', '11');
    fs.mkdirSync(sessDir, { recursive: true });
    const futureSec = Math.floor(Date.now() / 1000) + 7200;
    fs.writeFileSync(
      path.join(sessDir, 'rollout-1.jsonl'),
      `${JSON.stringify({
        timestamp: '2026-11-27T01:00:00Z',
        payload: {
          rate_limits: {
            limit_id: 'codex',
            primary: { used_percent: 42, window_minutes: 300, resets_at: futureSec },
            secondary: { used_percent: 68, window_minutes: 10080, resets_at: futureSec + 86400 },
          },
        },
      })}\n`,
      'utf8',
    );

    const profile = readCodexProfile(tmpCodex);
    assert.equal(profile.defaultModel, 'gpt-6.2-sol');
    assert.equal(profile.reasoningEffort, 'high');
    assert.equal(profile.account.loggedIn, true);
    assert.equal(profile.account.email, 'dev@example.com');
    assert.equal(profile.account.planType, 'plus');
    assert.equal(profile.usage.primary.usedPercent, 42);
    assert.equal(profile.usage.primary.isExpired, false);
    assert.equal(profile.usage.secondary.usedPercent, 68);
    assert.ok(!JSON.stringify(profile).includes('SECRET_ACCESS_TOKEN_DO_NOT_LEAK'));
  } finally {
    fs.rmSync(tmpCodex, { recursive: true, force: true });
  }
});

test('JobStore.waitForJob 应在任务完成时立刻唤醒并返回 gitDiffStat', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-job-wait-'));
  try {
    const store = new JobStore(tmpDir);
    const job = store.createJob({ kind: 'exec', cwd: tmpDir, prompt: 'demo' });
    setTimeout(() => {
      store.finishJob(job.id, 'completed', {
        exitCode: 0,
        changedFiles: ['src/demo.ts'],
        gitDiffStat: ' src/demo.ts | 10 +++++++---\n 1 file changed, 7 insertions(+), 3 deletions(-)',
      });
    }, 80);

    const start = Date.now();
    const waited = await store.waitForJob(job.id, 10);
    const costMs = Date.now() - start;
    assert.equal(waited.status, 'completed');
    assert.deepEqual(waited.changedFiles, ['src/demo.ts']);
    assert.match(waited.gitDiffStat, /1 file changed/);
    assert.ok(costMs < 3000, `应在任务完成时立刻唤醒，实际耗时 ${costMs}ms`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('validateSafeToken 与 quoteCmdArg 应拦截命令注入并正确保护含空格路径', () => {
  assert.doesNotThrow(() => validateSafeToken('gpt-6.2-sol', 'model'));
  assert.doesNotThrow(() => validateSafeToken('feature/fix_123', 'base_branch'));
  assert.throws(() => validateSafeToken('gpt&whoami', 'model'), /非法字符/);
  assert.throws(() => validateSafeToken('main; rm -rf /', 'base_branch'), /非法字符/);

  assert.equal(quoteCmdArg('C:\\My Projects\\app'), '"C:\\My Projects\\app"');
  assert.equal(quoteCmdArg('model_reasoning_effort="high"'), '"model_reasoning_effort=\\"high\\""');
  assert.equal(quoteCmdArg('workspace-write'), 'workspace-write');
});

test('normalizeProjectPath 与 JobStore.deleteJob 应支持按项目筛选清空且兼容路径格式差异', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-proj-filter-'));
  try {
    const store = new JobStore(tmpDir);
    const j1 = store.createJob({ kind: 'exec', cwd: 'D:\\Projects\\AppA\\', prompt: 'a1' });
    const j2 = store.createJob({ kind: 'exec', cwd: 'd:/projects/appa', prompt: 'a2' });
    const j3 = store.createJob({ kind: 'exec', cwd: 'D:\\Projects\\AppB', prompt: 'b1' });
    store.finishJob(j1.id, 'completed', { exitCode: 0 });
    store.finishJob(j2.id, 'completed', { exitCode: 0 });
    store.finishJob(j3.id, 'completed', { exitCode: 0 });

    if (process.platform === 'win32') {
      assert.equal(normalizeProjectPath('D:\\Projects\\AppA\\'), normalizeProjectPath('d:/projects/appa'));
    }

    const delRes = store.deleteJob('ALL_FINISHED', 'D:\\Projects\\AppA');
    assert.equal(delRes.deletedCount, 2);
    const remaining = store.listJobs();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, j3.id);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('skill-resolver 应准确发现技能、注入只读绝对路径且不自动附加 --add-dir', () => {
  const tmpSkillsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-skill-resolver-'));
  try {
    // 构造隔离的技能根目录，避免强依赖本机 ~/.agents/skills 或 ~/.gemini/config/skills 状态
    const nativeDir = path.join(tmpSkillsRoot, 'native-skills');
    const customDir = path.join(tmpSkillsRoot, 'custom-skills');
    const rpxDir = path.join(customDir, 'rpx-to-ureport');
    fs.mkdirSync(path.join(rpxDir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(rpxDir, 'SKILL.md'),
      '---\nname: rpx-to-ureport\ndescription: 解析润乾报表\n---\n# rpx-to-ureport\n',
      'utf8',
    );
    fs.writeFileSync(path.join(rpxDir, 'scripts', 'extract_rpx.py'), 'print("ok")\n', 'utf8');

    // 同时在 Codex 原生目录放同名技能，验证 inCodexNativeDir 合并标记与 $skillName 标识注入
    const nativeRpxDir = path.join(nativeDir, 'rpx-to-ureport');
    fs.mkdirSync(nativeRpxDir, { recursive: true });
    fs.writeFileSync(path.join(nativeRpxDir, 'SKILL.md'), '---\nname: rpx-to-ureport\n---\n', 'utf8');

    const customRoots = [
      { dir: customDir, codexNative: false, scope: 'user' },
      { dir: nativeDir, codexNative: true, scope: 'user' },
    ];
    const skills = listAvailableSkills('', customRoots);
    const rpxSkill = skills.find((s) => s.name === 'rpx-to-ureport');
    assert.ok(rpxSkill, '应能在自定义技能目录发现 rpx-to-ureport');
    assert.ok(rpxSkill.skillMdPath.endsWith('SKILL.md'));
    assert.ok(rpxSkill.scripts.some((p) => p.includes('extract_rpx.py')));
    assert.equal(rpxSkill.inCodexNativeDir, true);

    const resolved = resolveSkillsPromptBlock(['/rpx-to-ureport'], '', customRoots);
    assert.deepEqual(resolved.resolvedNames, ['rpx-to-ureport']);
    assert.match(resolved.promptBlock, /\$rpx-to-ureport/);
    assert.match(resolved.promptBlock, /只读/);
    assert.match(resolved.promptBlock, /extract_rpx\.py/);
  } finally {
    fs.rmSync(tmpSkillsRoot, { recursive: true, force: true });
  }

  // 仅在显式传 addDirs 时才附带 --add-dir
  const argsWithoutAddDir = buildCodexArgs({
    kind: 'exec',
    cwd: 'C:\\repo',
    sandbox: 'workspace-write',
    hasPrompt: true,
  });
  assert.ok(!argsWithoutAddDir.includes('--add-dir'));

  const argsWithAddDir = buildCodexArgs({
    kind: 'exec',
    cwd: 'C:\\repo',
    sandbox: 'workspace-write',
    addDirs: ['C:\\shared-lib'],
    hasPrompt: true,
  });
  assert.ok(argsWithAddDir.includes('--add-dir'));
  assert.ok(argsWithAddDir.includes('C:\\shared-lib'));
});

test('captureGitCheckpoint 与 rollbackCodexJob 应精准回滚改动、保留用户原未提交修改并拦截二次手工修改冲突', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rollback-repo-'));
  const execGit = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn('git', args, { cwd: tmpRepo, windowsHide: true, stdio: 'pipe' });
      let err = '';
      child.stderr.on('data', (c) => (err += c.toString('utf8')));
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err || `git exit ${code}`))));
    });

  try {
    await execGit(['init']);
    await execGit(['config', 'user.email', 'test@example.com']);
    await execGit(['config', 'user.name', 'Test User']);

    const fileA = path.join(tmpRepo, 'a.txt');
    const fileNew = path.join(tmpRepo, 'new-by-gpt.txt');
    fs.writeFileSync(fileA, 'line1-orig\nline2-orig\n', 'utf8');
    await execGit(['add', '.']);
    await execGit(['commit', '-m', 'init']);

    // 模拟用户在任务启动前已经手工修改了 line1（未提交）
    fs.writeFileSync(fileA, 'line1-user-dirty\nline2-orig\n', 'utf8');

    // 1. 拍摄任务前无侵入 Git 快照
    const snap = await captureGitCheckpoint(tmpRepo);
    assert.equal(snap.isGitRepo, true);
    assert.ok(snap.headSha.length >= 7);
    assert.ok(snap.stashSha.length >= 7, '工作区存在未提交改动时应生成悬空 stashSha');

    // 2. 模拟 GPT 修改了 fileA 并新建了 fileNew
    fs.writeFileSync(fileA, 'line1-user-dirty\nline2-by-gpt\n', 'utf8');
    fs.writeFileSync(fileNew, 'created by gpt\n', 'utf8');
    const postMtimes = {
      'a.txt': Math.trunc(fs.statSync(fileA).mtimeMs),
      'new-by-gpt.txt': Math.trunc(fs.statSync(fileNew).mtimeMs),
    };

    const mockJob = {
      id: 'job_test_rb',
      status: 'completed',
      worktree: false,
      rolledBack: false,
      cwd: tmpRepo,
      changedFiles: ['a.txt', 'new-by-gpt.txt'],
      checkpoint: {
        isGitRepo: snap.isGitRepo,
        headSha: snap.headSha,
        stashSha: snap.stashSha,
        preUntrackedFiles: snap.preUntrackedFiles,
        postFileMtimes: postMtimes,
      },
    };

    // 3. 模拟用户在 GPT 完成后又二次修改了 fileA（等待时间戳差异）
    const futureTime = new Date(Date.now() + 5000);
    fs.writeFileSync(fileA, 'line1-user-dirty\nline2-by-gpt-plus-user\n', 'utf8');
    fs.utimesSync(fileA, futureTime, futureTime);

    // 默认非强制回滚必须拦截冲突
    const blocked = await rollbackCodexJob(mockJob, { force: false });
    assert.equal(blocked.rolledBack, false);
    assert.deepEqual(blocked.conflicts, ['a.txt']);

    // 4. 传入 force=true 后精准回滚：保留用户启动前的 line1-user-dirty，撤回 GPT 的 line2，并删除新建文件
    const forced = await rollbackCodexJob(mockJob, { force: true });
    assert.equal(forced.rolledBack, true);
    assert.deepEqual(forced.restoredFiles, ['a.txt']);
    assert.deepEqual(forced.deletedFiles, ['new-by-gpt.txt']);
    assert.equal(
      fs.readFileSync(fileA, 'utf8').replace(/\r\n/g, '\n'),
      'line1-user-dirty\nline2-orig\n',
    );
    assert.equal(fs.existsSync(fileNew), false);

    // 5. Monorepo 子目录作为 cwd 时的快照与精准回滚验证
    const subDir = path.join(tmpRepo, 'packages', 'sub-app');
    fs.mkdirSync(subDir, { recursive: true });
    const subFile = path.join(subDir, 'index.js');
    fs.writeFileSync(subFile, 'export const v = 1;\n', 'utf8');
    await execGit(['add', '.']);
    await execGit(['commit', '-m', 'add sub-app']);

    const subSnap = await captureGitCheckpoint(subDir);
    assert.equal(subSnap.isGitRepo, true);
    assert.ok(subSnap.gitRoot, '子目录快照应解析出仓库根路径 gitRoot');

    fs.writeFileSync(subFile, 'export const v = 2;\n', 'utf8');
    const subJob = {
      id: 'job_test_subdir',
      status: 'completed',
      worktree: false,
      rolledBack: false,
      cwd: subDir,
      changedFiles: ['packages/sub-app/index.js'],
      checkpoint: {
        isGitRepo: subSnap.isGitRepo,
        gitRoot: subSnap.gitRoot,
        headSha: subSnap.headSha,
        stashSha: subSnap.stashSha,
        preUntrackedFiles: subSnap.preUntrackedFiles,
        postFileMtimes: {
          'packages/sub-app/index.js': Math.trunc(fs.statSync(subFile).mtimeMs),
        },
      },
    };
    const subRollback = await rollbackCodexJob(subJob, { force: false });
    assert.equal(subRollback.rolledBack, true);
    assert.equal(
      fs.readFileSync(subFile, 'utf8').replace(/\r\n/g, '\n'),
      'export const v = 1;\n',
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('JobStore 与 open_codex_console 应支持按对话 ID 隔离清理、返工继承与透传', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-conv-iso-'));
  const client = createMcpTestClient(tmpDir);
  try {
    const store = new JobStore(tmpDir);
    const jA = store.createJob({
      kind: 'exec',
      cwd: 'D:\\Projects\\SameApp',
      conversationId: 'conv_alpha',
      conversationTitle: '修复登录 Bug',
      threadId: 'thr_alpha_1',
      prompt: 'a',
    });
    const jB = store.createJob({
      kind: 'exec',
      cwd: 'D:\\Projects\\SameApp',
      conversationId: 'conv_beta',
      conversationTitle: '报表改造',
      threadId: 'thr_beta_1',
      prompt: 'b',
    });
    store.finishJob(jA.id, 'completed', { exitCode: 0, threadId: 'thr_alpha_1' });
    store.finishJob(jB.id, 'completed', { exitCode: 0, threadId: 'thr_beta_1' });

    // 验证 findJobByThreadId 可准确找到原对话用于 codex_resume 继承
    const found = store.findJobByThreadId('thr_alpha_1');
    assert.equal(found?.conversationId, 'conv_alpha');
    assert.equal(found?.conversationTitle, '修复登录 Bug');

    // 同一个项目下仅清理 conv_alpha，不应影响 conv_beta
    const delRes = store.deleteJob('ALL_FINISHED', { conversationId: 'conv_alpha' });
    assert.equal(delRes.deletedCount, 1);
    const left = store.listJobs();
    assert.equal(left.length, 1);
    assert.equal(left[0].id, jB.id);

    // 验证 open_codex_console 正确透传 activeConversationId 与 activeConversationTitle
    const openRes = await client.request('tools/call', {
      name: 'open_codex_console',
      arguments: {
        focusTab: 'monitor',
        cwd: 'D:\\Projects\\SameApp',
        conversation_id: 'conv_beta',
        conversation_title: '报表改造',
      },
    });
    assert.equal(openRes.result.structuredContent.activeConversationId, 'conv_beta');
    assert.equal(openRes.result.structuredContent.activeConversationTitle, '报表改造');
  } finally {
    client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('全局空参数打开不伪造当前项目，open_codex_console 可补绑无对话任务，且支持多目录分组清理', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-global-group-'));
  // 先预先在磁盘写入 3 条测试任务，再启动 MCP Server 检验读取、补绑与分组清理
  const seedStore = new JobStore(tmpDir);
  const jUnbound = seedStore.createJob({
    kind: 'exec',
    cwd: 'D:\\Work\\changjia\\applets',
    prompt: 'applets task',
  });
  const jSibling = seedStore.createJob({
    kind: 'exec',
    cwd: 'D:\\Work\\changjia\\CheYongRanQiServer',
    conversationId: 'conv_other',
    prompt: 'server task',
  });
  const jOtherProj = seedStore.createJob({
    kind: 'exec',
    cwd: 'D:\\Work\\game1',
    conversationId: 'conv_game',
    prompt: 'game task',
  });
  seedStore.finishJob(jUnbound.id, 'completed', { exitCode: 0 });
  seedStore.finishJob(jSibling.id, 'completed', { exitCode: 0 });
  seedStore.finishJob(jOtherProj.id, 'completed', { exitCode: 0 });

  const client = createMcpTestClient(tmpDir);
  try {
    // 1. 全局空参数打开：不应把最近任务目录伪造为 activeProjectCwd
    const globalOpen = await client.request('tools/call', {
      name: 'open_codex_console',
      arguments: {},
    });
    assert.equal(globalOpen.result.structuredContent.activeProjectCwd, '');

    // 2. open_codex_console 传入 jobId + conversation_id 时，自动为原无 conversationId 的任务补绑
    const bindOpen = await client.request('tools/call', {
      name: 'open_codex_console',
      arguments: {
        jobId: jUnbound.id,
        conversation_id: 'conv_bound',
        conversation_title: '补绑测试',
      },
    });
    const boundJob = bindOpen.result.structuredContent.jobs.find((j) => j.id === jUnbound.id);
    assert.equal(boundJob?.conversationId, 'conv_bound');
    assert.equal(boundJob?.conversationTitle, '补绑测试');

    // 已绑定 conversationId 的任务不应被二次误覆盖，且不应泄露给其他 conversation_id 的返回列表
    const retryOpen = await client.request('tools/call', {
      name: 'open_codex_console',
      arguments: {
        jobId: jSibling.id,
        conversation_id: 'conv_hijack',
      },
    });
    assert.equal(
      retryOpen.result.structuredContent.jobs.some((j) => j.id === jSibling.id),
      false,
    );
    const siblingStatus = await client.request('tools/call', {
      name: 'codex_job_status',
      arguments: { job_id: jSibling.id },
    });
    assert.equal(siblingStatus.result.structuredContent.job?.conversationId, 'conv_other');

    // 3. 多文件夹分组批量清理（cwds 数组）：一次性清空 changjia 下两个子目录，保留 game1
    const delRes = await client.request('tools/call', {
      name: 'app_delete_job',
      arguments: {
        job_id: 'ALL_FINISHED',
        cwds: ['D:\\Work\\changjia\\applets', 'D:\\Work\\changjia\\CheYongRanQiServer'],
      },
    });
    assert.equal(delRes.result.structuredContent.deletedCount, 2);
    assert.equal(delRes.result.structuredContent.jobs.length, 1);
    assert.equal(delRes.result.structuredContent.jobs[0].id, jOtherProj.id);

    // 4. 验证 conversation_id 与 job_ids 联合清理，以及 projectName 大小写不敏感清理
    const localStore = new JobStore(tmpDir);
    const jLoose = localStore.createJob({
      kind: 'exec',
      cwd: 'D:\\Work\\misc',
      prompt: 'unbound job',
    });
    const jNamed = localStore.createJob({
      kind: 'exec',
      cwd: 'D:\\Work\\other-dir',
      projectName: 'ChangJia',
      prompt: 'named project job',
    });
    localStore.finishJob(jLoose.id, 'completed', { exitCode: 0 });
    localStore.finishJob(jNamed.id, 'completed', { exitCode: 0 });

    const unionDel = localStore.deleteJob('ALL_FINISHED', {
      conversationId: 'pane_temp_1',
      jobIds: [jLoose.id],
    });
    assert.equal(unionDel.deletedCount, 1);
    assert.equal(localStore.getJob(jLoose.id), null);

    const caseInsensitiveDel = localStore.deleteJob('ALL_FINISHED', {
      projectName: 'changjia',
    });
    assert.equal(caseInsensitiveDel.deletedCount, 1);
    assert.equal(localStore.getJob(jNamed.id), null);

    // 5. 验证已结束任务的 codex_job_status 返回文本不应冗余附带 open_codex_console 同步提示
    const statusRes = await client.request('tools/call', {
      name: 'codex_job_status',
      arguments: { job_id: jOtherProj.id },
    });
    const statusText = statusRes.result.content?.[0]?.text || '';
    assert.equal(statusText.includes('下一步同步监控'), false);
  } finally {
    client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildCodexArgs 与 quoteCmdArg 应正确处理 GEMINI.md 原生回退配置与 Windows 引号转义', () => {
  const execWithFallback = buildCodexArgs({
    kind: 'exec',
    cwd: 'C:\\repo',
    sandbox: 'workspace-write',
    enableGeminiFallback: true,
    hasPrompt: true,
  });
  const fallbackIdx = execWithFallback.indexOf('project_doc_fallback_filenames=["GEMINI.md"]');
  assert.ok(fallbackIdx > 0);
  assert.equal(execWithFallback[fallbackIdx - 1], '-c');

  const reviewWithFallback = buildCodexArgs({
    kind: 'review',
    cwd: 'C:\\repo',
    enableGeminiFallback: true,
    hasPrompt: true,
  });
  assert.ok(reviewWithFallback.includes('project_doc_fallback_filenames=["GEMINI.md"]'));

  const resumeArgs = buildCodexArgs({
    kind: 'resume',
    cwd: 'C:\\repo',
    threadId: 'thr_1',
    enableGeminiFallback: true,
    hasPrompt: true,
  });
  assert.equal(resumeArgs.includes('project_doc_fallback_filenames=["GEMINI.md"]'), false);

  const quoted = quoteCmdArg('project_doc_fallback_filenames=["GEMINI.md"]');
  assert.equal(quoted, '"project_doc_fallback_filenames=[\\"GEMINI.md\\"]"');
});

test('rule-resolver 应正确执行扫描、去重、兜底、排除、分级预算降级与 resume 显式追加', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rules-test-'));
  const projRulesDir = path.join(tmpRoot, 'proj', '.agents', 'rules');
  const globalRulesDir = path.join(tmpRoot, 'global-rules');
  const codexHomeWithAgents = path.join(tmpRoot, 'codex-with-agents');
  const codexHomeEmpty = path.join(tmpRoot, 'codex-empty');
  const globalGeminiFile = path.join(tmpRoot, 'GEMINI.md');

  fs.mkdirSync(projRulesDir, { recursive: true });
  fs.mkdirSync(globalRulesDir, { recursive: true });
  fs.mkdirSync(codexHomeWithAgents, { recursive: true });
  fs.mkdirSync(codexHomeEmpty, { recursive: true });

  try {
    // 准备项目规则：always_on、同名覆盖全局、条件规则、超大规则
    fs.writeFileSync(
      path.join(projRulesDir, 'code-style.md'),
      '---\ntrigger: always_on\ndescription: 项目编码规范\n---\n项目级：所有新增函数必须写中文注释。\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(projRulesDir, 'api-rule.md'),
      '---\ntrigger: glob\nglobs: src/api/**\ndescription: 接口层约束\n---\n接口必须校验鉴权。\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(projRulesDir, 'huge-rule.md'),
      `---\ntrigger: always_on\ndescription: 超大规范文档\n---\n${'A'.repeat(4500)}\n`,
      'utf8',
    );

    // 准备全局规则：同名被项目覆盖、普通 always_on、codex:false 排除、配置名单排除
    fs.writeFileSync(
      path.join(globalRulesDir, 'code-style.md'),
      '---\ntrigger: always_on\n---\n全局级：应当被项目同名规则覆盖。\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(globalRulesDir, 'global-always.md'),
      '全局常驻规则：禁止硬编码密钥。\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(globalRulesDir, 'chat-only.md'),
      '---\ntrigger: always_on\ncodex: false\n---\n仅主对话生效的交互规则。\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(globalRulesDir, 'excluded-by-cfg.md'),
      '---\ntrigger: always_on\n---\n通过插件配置排除的规则。\n',
      'utf8',
    );

    // 准备 Codex AGENTS.md 与全局兜底 GEMINI.md
    fs.writeFileSync(path.join(codexHomeWithAgents, 'AGENTS.md'), '# Codex Global\n已同步。', 'utf8');
    fs.writeFileSync(globalGeminiFile, '全局 GEMINI 兜底约束：必须使用中文注释。\n', 'utf8');

    assert.equal(hasCodexGlobalAgentsMd(codexHomeWithAgents), true);
    assert.equal(hasCodexGlobalAgentsMd(codexHomeEmpty), false);

    // 1. 存在 ~/.codex/AGENTS.md 时：不启用全局 GEMINI 兜底，条件规则不自动带入，超 4KB 自动降级为路径
    const res1 = resolveRulesPromptBlock({
      autoInject: true,
      excludedRules: ['excluded-by-cfg'],
      nativeFallbackEnabled: true,
      customProjectDirs: [projRulesDir],
      customGlobalRulesDir: globalRulesDir,
      customCodexHome: codexHomeWithAgents,
      customGlobalGeminiPaths: [globalGeminiFile],
    });
    assert.deepEqual(res1.meta.inlineRules, ['code-style', 'global-always']);
    assert.deepEqual(res1.meta.pathRules, ['huge-rule']);
    assert.deepEqual(res1.meta.excludedRules.sort(), ['chat-only', 'excluded-by-cfg']);
    assert.equal(res1.meta.globalFallbackUsed, false);
    assert.equal(res1.meta.nativeFallbackEnabled, true);
    assert.match(res1.promptBlock, /项目级：所有新增函数必须写中文注释/);
    assert.equal(res1.promptBlock.includes('全局级：应当被项目同名规则覆盖'), false);
    assert.equal(res1.promptBlock.includes('接口必须校验鉴权'), false);
    assert.match(res1.promptBlock, /超出内联预算/);
    assert.match(res1.promptBlock, /在非交互执行模式下可忽略/);

    // 2. 缺失 ~/.codex/AGENTS.md 时：自动启用全局 GEMINI.md 兜底，同时验证显式条件规则与缺失规则告警
    const res2 = resolveRulesPromptBlock({
      autoInject: true,
      explicitRules: ['api-rule', 'not-exist-rule'],
      customProjectDirs: [projRulesDir],
      customGlobalRulesDir: globalRulesDir,
      customCodexHome: codexHomeEmpty,
      customGlobalGeminiPaths: [globalGeminiFile],
    });
    assert.equal(res2.meta.globalFallbackUsed, true);
    assert.ok(res2.meta.inlineRules.includes('api-rule'));
    assert.ok(res2.meta.inlineRules.includes('global-GEMINI'));
    assert.deepEqual(res2.meta.missingRules, ['not-exist-rule']);
    assert.match(res2.promptBlock, /接口必须校验鉴权/);
    assert.match(res2.promptBlock, /全局 GEMINI 兜底约束/);

    // 3. 模拟 codex_resume：关闭 autoInject 但显式追加条件规则，不应重复带入 always_on
    const resResume = resolveRulesPromptBlock({
      autoInject: false,
      includeGlobalFallback: false,
      explicitRules: ['api-rule'],
      customProjectDirs: [projRulesDir],
      customGlobalRulesDir: globalRulesDir,
      customCodexHome: codexHomeEmpty,
      customGlobalGeminiPaths: [globalGeminiFile],
    });
    assert.deepEqual(resResume.meta.inlineRules, ['api-rule']);
    assert.equal(resResume.meta.globalFallbackUsed, false);
    assert.equal(resResume.promptBlock.includes('全局常驻规则'), false);

    // 4. ConfigStore 清洗 autoInjectRules 与 excludedRules
    const cfgDir = path.join(tmpRoot, 'cfg');
    const store = new ConfigStore(cfgDir);
    assert.equal(store.getConfig().autoInjectRules, true);
    assert.deepEqual(store.getConfig().excludedRules, []);
    const saved = store.saveConfig({
      autoInjectRules: false,
      excludedRules: 'grill-me-rule.md, chat-style，chat-style',
    });
    assert.equal(saved.autoInjectRules, false);
    assert.deepEqual(saved.excludedRules, ['grill-me-rule', 'chat-style']);

    // 5. parseRuleFrontmatter 正确解析折叠 description 与 codex: false
    const parsed = parseRuleFrontmatter('---\ntrigger: model_decision\ncodex: false\ndescription: >-\n  第一行\n  第二行\n---\n正文内容');
    assert.equal(parsed.trigger, 'model_decision');
    assert.equal(parsed.codexDisabled, true);
    assert.equal(parsed.description, '第一行 第二行');
    assert.equal(parsed.body, '正文内容');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v0.2.0 ConfigStore 与 JobStore 向后兼容及心跳/停滞唤醒测试', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-v02-store-'));
  try {
    // 1. 模拟旧版 config.json 缺少 defaultIdleTimeoutSec / autoCancelOnStall
    fs.writeFileSync(
      path.join(tmpDir, 'config.json'),
      JSON.stringify({ version: 1, defaultModel: 'gpt-5.3-codex', defaultTimeoutSec: 360 }),
      'utf8',
    );
    const cfgStore = new ConfigStore(tmpDir);
    const cfg = cfgStore.getConfig();
    assert.equal(cfg.defaultIdleTimeoutSec, 90);
    assert.equal(cfg.autoCancelOnStall, false);
    assert.equal(cfg.enableHooks, true);
    assert.equal(cfg.slimRuntime, true);
    assert.equal(cfg.ephemeral, false);
    assert.equal(cfg.defaultSyncWaitSec, 90);
    assert.equal(cfgStore.saveConfig({ defaultSyncWaitSec: -1 }).defaultSyncWaitSec, 0);
    assert.equal(cfgStore.saveConfig({ defaultSyncWaitSec: 155 }).defaultSyncWaitSec, 150);
    const restored = cfgStore.saveConfig({ defaultSyncWaitSec: '无效', ephemeral: 'false' });
    assert.equal(restored.defaultSyncWaitSec, 90);
    assert.equal(restored.ephemeral, false);
    assert.equal(cfg.presets[0].schemaPreset, '');

    // clampIdleTimeout 支持 0 关闭与 [15, 1800] 限幅
    assert.equal(clampIdleTimeout(0), 0);
    assert.equal(clampIdleTimeout('0'), 0);
    assert.equal(clampIdleTimeout(5), 15);
    assert.equal(clampIdleTimeout(9999), 1800);
    const saved = cfgStore.saveConfig({ defaultIdleTimeoutSec: 0, autoCancelOnStall: true });
    assert.equal(saved.defaultIdleTimeoutSec, 0);
    assert.equal(saved.autoCancelOnStall, true);

    // 2. 模拟旧版 jobs.json 缺少 v0.2.0 新增字段
    fs.writeFileSync(
      path.join(tmpDir, 'jobs.json'),
      JSON.stringify([
        {
          id: 'job_legacy_1',
          kind: 'exec',
          status: 'completed',
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-01T00:01:00.000Z',
          finishedAt: '2026-11-01T00:01:00.000Z',
        },
      ]),
      'utf8',
    );
    const jobStore = new JobStore(tmpDir);
    const legacy = jobStore.getJob('job_legacy_1');
    assert.equal(legacy.lastEventAt, '2026-11-01T00:01:00.000Z');
    assert.equal(legacy.stalled, false);
    assert.equal(legacy.stallCount, 0);
    assert.equal(legacy.noChangesWarning, false);
    for (const field of ['slimRuntime', 'slimFallback', 'ephemeral', 'handoffToBackground']) {
      assert.equal(legacy[field], false);
    }
    // 升级前已完成的历史任务不应重新提醒。
    assert.equal(legacy.ackedStatus, 'completed');
    assert.equal(legacy.ackedStallCount, 0);

    // 3. 测试 markStalled 立刻唤醒阻塞中的 waitForJob，以及 touchActivity 清除 stalled
    const job = jobStore.createJob({ kind: 'exec', cwd: tmpDir, idleTimeoutSec: 60 });
    const waitPromise = jobStore.waitForJob(job.id, 10);
    setTimeout(() => {
      jobStore.markStalled(job.id, 61, 'npm test');
    }, 30);
    const woke = await waitPromise;
    assert.equal(woke.status, 'running');
    assert.equal(woke.stalled, true);
    assert.equal(woke.stallCount, 1);
    assert.ok(woke.events.some((e) => e.type === 'stall'));

    jobStore.touchActivity(job.id);
    const recovered = jobStore.getJob(job.id);
    assert.equal(recovered.stalled, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.2.0 schema-presets 契约解析、Prompt 回退与 JSON 提取容错测试', () => {
  // 1. 内置契约解析与 OpenAI Strict Schema 校验（additionalProperties: false 时 required 必须覆盖全部 properties）
  const assertStrictObjectSchemas = (node, trace = 'root') => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'object' && node.additionalProperties === false && node.properties) {
      const propKeys = Object.keys(node.properties);
      const reqSet = new Set(Array.isArray(node.required) ? node.required : []);
      for (const key of propKeys) {
        assert.ok(reqSet.has(key), `${trace} 缺少必填声明 key: ${key}`);
      }
      for (const key of propKeys) {
        assertStrictObjectSchemas(node.properties[key], `${trace}.${key}`);
      }
    }
    if (node.type === 'array' && node.items) {
      assertStrictObjectSchemas(node.items, `${trace}[]`);
    }
  };
  for (const [name, schema] of Object.entries(SCHEMA_PRESETS)) {
    assertStrictObjectSchemas(schema, name);
  }

  const reviewPreset = resolveOutputSchema({ schemaPreset: 'review-findings' });
  assert.equal(reviewPreset.presetName, 'review-findings');
  assert.deepEqual(reviewPreset.schema, SCHEMA_PRESETS['review-findings']);

  // 2. 自定义 outputSchema 优先级高于 schemaPreset
  const custom = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  const resolvedCustom = resolveOutputSchema({ outputSchema: custom, schemaPreset: 'code-change' });
  assert.deepEqual(resolvedCustom.schema, custom);

  // 3. 非法 preset 报错
  assert.throws(() => resolveOutputSchema({ schemaPreset: 'non-existent' }), /未知的 schema_preset/);

  // 4. Prompt 约束块生成与 JSON / Markdown 提取
  const block = buildSchemaPromptBlock(custom);
  assert.match(block, /输出格式强制要求/);
  const direct = extractStructuredJson('{"ok": true}');
  assert.equal(direct.ok, true);
  assert.deepEqual(direct.value, { ok: true });

  const fenced = extractStructuredJson('说明如下：\n```json\n{"ok": false, "msg": "fail"}\n```');
  assert.equal(fenced.ok, true);
  assert.deepEqual(fenced.value, { ok: false, msg: 'fail' });

  const invalid = extractStructuredJson('这是一段纯文本建议，没有任何 JSON。');
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /未包含可解析的合法 JSON/);
});

test('v0.2.0 executeCodexTask 静默告警唤醒、自动终止、契约回退与空改动警告测试', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-v02-runner-'));
  const workDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(workDir, { recursive: true });

  try {
    // 1. 静默软告警唤醒 + 恢复输出 + Prompt 回退提取 structuredResult + workspace-write 无改动警告
    const store1 = new JobStore(path.join(tmpRoot, 'data1'));
    const job1 = await executeCodexTask(
      {
        kind: 'exec',
        cwd: workDir,
        sandbox: 'workspace-write',
        prompt: '请修复边界问题',
        schemaPreset: 'code-change',
        background: true,
        _idleTimeoutMs: 60,
        _stallCheckIntervalMs: 20,
        _forcePromptSchemaFallback: true,
        slimRuntime: false,
        _spawnFn: () =>
          spawn(
            process.execPath,
            [
              '-e',
              `
              process.stdin.resume();
              let input = '';
              process.stdin.on('data', d => input += d);
              process.stdin.on('end', () => {
                setTimeout(() => {
                  const msg = JSON.stringify({ applied: false, summary: '仅分析未改文件' });
                  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr_v02_1' }));
                  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: msg } }));
                }, 140);
              });
              `,
            ],
            { stdio: ['pipe', 'pipe', 'pipe'] },
          ),
      },
      store1,
    );

    // waitForJob 应先在 ~60ms 被软告警提前唤醒
    const woke = await store1.waitForJob(job1.id, 5);
    assert.equal(woke.status, 'running');
    assert.equal(woke.stalled, true);

    // 继续等待直至子进程自然结束
    const finished1 = await store1.waitForJob(job1.id, 5);
    assert.equal(finished1.status, 'completed');
    assert.equal(finished1.stalled, false);
    assert.equal(finished1.threadId, 'thr_v02_1');
    assert.deepEqual(finished1.structuredResult, { applied: false, summary: '仅分析未改文件' });
    assert.equal(finished1.noChangesWarning, true);
    assert.match(finished1.prompt, /输出格式强制要求/);

    // 2. 显式开启 autoCancelOnStall 时自动终止卡死子进程
    const store2 = new JobStore(path.join(tmpRoot, 'data2'));
    const finished2 = await executeCodexTask(
      {
        kind: 'exec',
        cwd: workDir,
        sandbox: 'read-only',
        prompt: '长时间卡住的任务',
        slimRuntime: false,
        autoCancelOnStall: true,
        idleTimeoutSec: 90,
        _idleTimeoutMs: 60,
        _stallCheckIntervalMs: 20,
        _spawnFn: () =>
          spawn(
            process.execPath,
            ['-e', 'setTimeout(() => {}, 5000);'],
            { stdio: ['pipe', 'pipe', 'pipe'] },
          ),
      },
      store2,
    );
    assert.equal(finished2.status, 'failed');
    assert.match(finished2.error, /静默超过/);

    // 3. 验证 buildCodexArgs 支持 outputSchemaFile 与默认静默超时毫秒解析不误转为 0
    assert.equal(resolveEffectiveIdleTimeoutMs(90, null), 90000);
    assert.equal(resolveEffectiveIdleTimeoutMs(0, null), 0);
    assert.equal(resolveEffectiveIdleTimeoutMs(90, 60), 60);

    const argsWithSchema = buildCodexArgs({
      kind: 'exec',
      cwd: workDir,
      sandbox: 'read-only',
      outputSchemaFile: 'C:\\tmp\\schema.json',
      hasPrompt: true,
    });
    assert.ok(argsWithSchema.includes('--output-schema'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('空 --data-dir= 参数应回退到 PLUGIN_DATA 且支持保存完整档位的默认思考强度', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-empty-datadir-'));

  // 1. 直接传入空目录给 ConfigStore 必须显式报错，防止静默生成相对路径 config.json
  assert.throws(() => new ConfigStore(''), /dataDir/);

  // 2. 启动带空 --data-dir= 的 MCP Server，验证回退到 PLUGIN_DATA 环境变量并成功保存配置
  const child = spawn(process.execPath, [SERVER_ENTRY, '--data-dir='], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PLUGIN_DATA: tmpDataDir },
  });
  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    const handler = pending.get(msg.id);
    if (handler) {
      pending.delete(msg.id);
      handler(msg);
    }
  });
  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP 请求超时: ${method}`));
      }, 15000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    await request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });

    // 校验工具 schema 中的 reasoning_effort.enum 覆盖 low~ultra 全部档位
    const expectedEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
    const toolsRes = await request('tools/list');
    for (const toolName of ['codex_exec', 'codex_resume', 'codex_review']) {
      const tool = toolsRes.result.tools.find((t) => t.name === toolName);
      assert.deepEqual(tool.inputSchema.properties.reasoning_effort.enum, expectedEfforts);
      const props = tool.inputSchema.properties;
      assert.equal(props.slim_runtime.type, 'boolean');
      assert.equal(props.sync_wait_sec.minimum, 0);
      assert.equal(props.sync_wait_sec.maximum, 150);
      assert.equal('ephemeral' in props, toolName !== 'codex_resume');
    }

    // 校验保存 max 思考强度落盘成功，不再触发 mkdir '' ENOENT
    const saveMax = await request('tools/call', {
      name: 'app_save_config',
      arguments: {
        config: {
          defaultReasoningEffort: 'MAX',
        },
      },
    });
    assert.equal(saveMax.result.isError, undefined);
    assert.equal(saveMax.result.structuredContent.config.defaultReasoningEffort, 'max');

    const persisted = JSON.parse(fs.readFileSync(path.join(tmpDataDir, 'config.json'), 'utf8'));
    assert.equal(persisted.defaultReasoningEffort, 'max');

    // 校验非法思考强度被清洗回空字符串（继承本机）
    const saveInvalid = await request('tools/call', {
      name: 'app_save_config',
      arguments: {
        config: {
          defaultReasoningEffort: 'invalid-level',
        },
      },
    });
    assert.equal(saveInvalid.result.structuredContent.config.defaultReasoningEffort, '');

    // 校验预设级 reasoningEffort 持久化及 buildCodexArgs 对 ultra 的透传
    const localStore = new ConfigStore(tmpDataDir);
    const savedPreset = localStore.saveConfig({
      defaultReasoningEffort: 'ultra',
      presets: [
        {
          id: 'deep-debug',
          name: '深度排障',
          mode: 'exec',
          sandbox: 'read-only',
          reasoningEffort: 'xhigh',
        },
      ],
    });
    assert.equal(savedPreset.defaultReasoningEffort, 'ultra');
    assert.equal(savedPreset.presets[0].reasoningEffort, 'xhigh');

    const ultraArgs = buildCodexArgs({
      kind: 'exec',
      cwd: tmpDataDir,
      sandbox: 'read-only',
      reasoningEffort: 'ultra',
      hasPrompt: true,
    });
    assert.ok(ultraArgs.includes('model_reasoning_effort="ultra"'));

    const maxReviewArgs = buildCodexArgs({
      kind: 'review',
      cwd: tmpDataDir,
      reasoningEffort: 'max',
      hasPrompt: false,
    });
    assert.ok(maxReviewArgs.includes('model_reasoning_effort="max"'));
  } finally {
    rl.close();
    child.kill();
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test('app_get_dashboard_state 应支持按会话过滤、非选中任务摘要瘦身与按需省略技能/档案，且兼容空参全量返回', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-dash-slim-'));
  try {
    const store = new JobStore(tmpDir);
    const j1 = store.createJob({
      kind: 'exec',
      cwd: 'D:\\repo-a',
      prompt: 'A'.repeat(600),
      conversationId: 'conv-alpha',
    });
    store.appendEvent(j1.id, { type: 'command', title: '执行测试', detail: 'npm test' });
    store.finishJob(j1.id, 'completed', { lastMessage: '详细汇报-1', gitDiffStat: '1 file changed' });

    const j2 = store.createJob({
      kind: 'exec',
      cwd: 'D:\\repo-a',
      prompt: 'B'.repeat(600),
      conversationId: 'conv-alpha',
    });
    store.appendEvent(j2.id, { type: 'command', title: '执行构建', detail: 'npm run build' });
    store.finishJob(j2.id, 'completed', { lastMessage: '详细汇报-2', gitDiffStat: '2 files changed' });

    const jOther = store.createJob({
      kind: 'exec',
      cwd: 'D:\\repo-b',
      prompt: '其他对话任务',
      conversationId: 'conv-beta',
    });
    store.finishJob(jOther.id, 'completed', { lastMessage: '其他汇报' });

    const client = createMcpTestClient(tmpDir);
    try {
      await client.request('initialize', { protocolVersion: '2025-03-26' });

      // 1. 按对话过滤 + 摘要瘦身 + 省略技能与档案
      const slimRes = await client.request('tools/call', {
        name: 'app_get_dashboard_state',
        arguments: {
          conversation_id: 'conv-alpha',
          selected_job_id: j1.id,
          summary_only: true,
          include_skills: false,
          include_profile: false,
        },
      });
      const slimSc = slimRes.result.structuredContent;
      assert.equal(slimSc.jobs.length, 2);
      assert.equal(slimSc.availableSkills, undefined);
      assert.equal(slimSc.codexProfile, undefined);

      const fullItem = slimSc.jobs.find((j) => j.id === j1.id);
      const summaryItem = slimSc.jobs.find((j) => j.id === j2.id);
      assert.ok(fullItem);
      assert.ok(summaryItem);
      assert.equal(fullItem.isSummary, undefined);
      assert.equal(fullItem.lastMessage, '详细汇报-1');
      assert.ok(fullItem.events.length >= 2);

      assert.equal(summaryItem.isSummary, true);
      assert.equal(summaryItem.lastMessage, '');
      assert.equal(summaryItem.gitDiffStat, '');
      assert.equal(summaryItem.events.length, 0);
      assert.equal(summaryItem.prompt.length, 240);

      // 2. 空参调用保持完全向后兼容
      const fullRes = await client.request('tools/call', {
        name: 'app_get_dashboard_state',
        arguments: {},
      });
      const fullSc = fullRes.result.structuredContent;
      assert.equal(fullSc.jobs.length, 3);
      assert.ok(Array.isArray(fullSc.availableSkills));
      assert.ok(fullSc.codexProfile);
    } finally {
      client.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readCodexProfile 应在超大 .jsonl 会话日志场景下通过尾部读取准确提取 rate_limits', () => {
  const tmpCodex = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tail-read-'));
  try {
    const sessDir = path.join(tmpCodex, 'sessions', '2026', '12', '23');
    fs.mkdirSync(sessDir, { recursive: true });
    const bigFile = path.join(sessDir, 'rollout-big.jsonl');

    // 写入超过 320 KB 的前置噪声行，再在末尾写入真实 rate_limits
    const paddingLine = `${JSON.stringify({ type: 'log', payload: 'X'.repeat(4000) })}\n`;
    const futureReset = Math.floor(Date.now() / 1000) + 3600;
    const tailLine = `${JSON.stringify({
      timestamp: '2026-12-23T08:00:00.000Z',
      payload: {
        rate_limits: {
          limit_id: 'codex',
          plan_type: 'pro',
          primary: { used_percent: 42, window_minutes: 300, resets_at: futureReset },
          secondary: { used_percent: 18, window_minutes: 10080, resets_at: futureReset + 86400 },
        },
      },
    })}\n`;
    fs.writeFileSync(bigFile, paddingLine.repeat(85) + tailLine, 'utf8');

    const profile = readCodexProfile(tmpCodex);
    assert.ok(profile.usage);
    assert.equal(profile.usage.source, 'local');
    assert.equal(profile.usage.primary.usedPercent, 42);
    assert.equal(profile.usage.secondary.usedPercent, 18);
  } finally {
    fs.rmSync(tmpCodex, { recursive: true, force: true });
  }
});

test('对话隔离护栏：空参打开不回退选中其他对话任务，bound_job_ids 与 deleteJob 均不得穿透其他对话', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-iso-guard-'));
  try {
    const store = new JobStore(tmpDir);
    const jConvA = store.createJob({
      kind: 'exec',
      cwd: 'D:\\repo-iso',
      prompt: '对话 A 的任务',
      conversationId: 'conv-A',
    });
    store.finishJob(jConvA.id, 'completed', { lastMessage: 'A 完成' });

    const jConvB = store.createJob({
      kind: 'exec',
      cwd: 'D:\\repo-iso',
      prompt: '对话 B 的任务',
      conversationId: 'conv-B',
    });
    store.finishJob(jConvB.id, 'completed', { lastMessage: 'B 完成' });

    const jUnbound = store.createJob({
      kind: 'exec',
      cwd: 'D:\\repo-iso',
      prompt: '未归属任务',
      conversationId: '',
    });
    store.finishJob(jUnbound.id, 'completed', { lastMessage: '未归属完成' });

    const client = createMcpTestClient(tmpDir);
    try {
      await client.request('initialize', { protocolVersion: '2025-03-26' });

      // 1. 空参打开 open_codex_console({})：selectedJobId 必须为空且 explicitJobSelection 为 false，默认停留 dispatch
      const emptyOpen = await client.request('tools/call', {
        name: 'open_codex_console',
        arguments: {},
      });
      const emptySc = emptyOpen.result.structuredContent;
      assert.equal(emptySc.selectedJobId, '');
      assert.equal(emptySc.explicitJobSelection, false);
      assert.equal(emptySc.focusTab, 'dispatch');

      // 2. 指定 conversation_id 打开：仅返回该对话任务，不包含其他对话任务
      const convBOpen = await client.request('tools/call', {
        name: 'open_codex_console',
        arguments: { conversation_id: 'conv-B' },
      });
      const convBSc = convBOpen.result.structuredContent;
      assert.equal(convBSc.jobs.length, 1);
      assert.equal(convBSc.jobs[0].id, jConvB.id);
      assert.equal(convBSc.selectedJobId, jConvB.id);

      // 3. app_get_dashboard_state 的 bound_job_ids 不得穿透返回已归属 conv-A 的任务，仅放行未归属任务
      const guardDash = await client.request('tools/call', {
        name: 'app_get_dashboard_state',
        arguments: {
          conversation_id: 'pane_tmp_123',
          bound_job_ids: [jConvA.id, jUnbound.id],
          include_skills: false,
          include_profile: false,
        },
      });
      const guardJobs = guardDash.result.structuredContent.jobs;
      assert.deepEqual(
        guardJobs.map((j) => j.id),
        [jUnbound.id],
      );

      // 4. app_delete_job 按 conv-B + bound_job_ids 清理时，绝不得误删 conv-A 的任务
      const delRes = await client.request('tools/call', {
        name: 'app_delete_job',
        arguments: {
          job_id: 'ALL_FINISHED',
          conversation_id: 'conv-B',
          job_ids: [jConvA.id, jUnbound.id],
        },
      });
      assert.equal(delRes.result.structuredContent.deletedCount, 2);
      assert.equal(delRes.result.structuredContent.jobs.length, 0);

      // 校验磁盘/内存中 conv-A 的任务安然无恙
      const checkA = await client.request('tools/call', {
        name: 'codex_job_status',
        arguments: { job_id: jConvA.id },
      });
      assert.equal(checkA.result.isError, undefined);
      assert.equal(checkA.result.structuredContent.job.id, jConvA.id);
    } finally {
      client.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
