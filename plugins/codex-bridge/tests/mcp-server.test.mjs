import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { AppServerClient } from '../server/app-server-client.mjs';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  canSteerJob, computeDashboardSignature, createDraftStore, findParentJob,
  followupThreadId, renderStructuredResultSection,
} from '../ui/src/monitor.ts';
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
import { JobStore, normalizeProjectPath, normalizeWritePath } from '../server/job-store.mjs';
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
 * 在隔离目录生成本地 CLI 替身，记录帮助探测、执行参数和审查指令，不调用模型或用户账号。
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
if (args[0] === 'app-server' && args.includes('--stdio')) {
  let sequence = 0;
  const turns = new Map();
  /** 写入替身发给桥接器的单行协议消息。 */
  function send(msg) { console.log(JSON.stringify(msg)); }
  /** 保存收到的协议消息和进程号，供测试验证复用、顺序和参数。 */
  function log(msg) {
    fs.appendFileSync(path.join(home, 'rpc.jsonl'), JSON.stringify({ ...msg, pid: process.pid }) + '\\n');
  }
  /** 发送指定线程的最终消息及终态，便于模拟不同轮次的交错结束。 */
  function complete(threadId, text, status = 'completed') {
    const turnId = turns.get(threadId).id;
    if (text) send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text } } });
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status } } });
  }
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const msg = JSON.parse(line);
    log(msg);
    const { id, method, params = {} } = msg;
    const { threadId } = params;
    const prompt = params.input?.[0].text;
    if (method === 'initialize') {
      if (process.env.MOCK_INIT === 'pending') continue;
      if (process.env.MOCK_INIT === 'exit' || (process.env.MOCK_INIT === 'slim' && args.includes('-c'))) {
        console.error('模拟启动失败');
        process.exit(9);
      }
      if (process.env.MOCK_INIT === 'reject') send({ id, error: { message: '不支持该协议' } });
      else send({ id, result: { userAgent: 'fixture' } });
    } else if (method === 'account/rateLimits/read') {
      if (process.env.MOCK_RATE_ERROR) send({ id, error: { message: '热查询不可用' } });
      else send({ id, result: { rateLimits: { primary: { usedPercent: 45 } } } });
    } else if (method === 'thread/list') {
      send({ id, result: { data: [{ id: 'external' }] } });
    } else if (['thread/start', 'thread/resume', 'thread/fork'].includes(method)) {
      if (threadId === 'missing' || (method === 'thread/resume' && fs.existsSync(path.join(home, 'stale-' + threadId)))) {
        send({ id, error: { message: 'thread not found' } });
        continue;
      }
      if (params.model === 'reject-open' || params.model === 'dirty-open') {
        if (params.model === 'dirty-open') fs.writeFileSync(path.join(params.cwd, 'keep.txt'), 'keep');
        send({ id, error: { message: '拒绝打开会话' } });
        continue;
      }
      const tid = method === 'thread/resume' ? threadId : 'thr-' + process.pid + '-' + ++sequence;
      send({ id, result: { thread: { id: tid } } });
    } else if (method === 'turn/start') {
      if (prompt === '拒绝轮次') {
        send({ id, error: { message: '本轮无法执行' } });
        continue;
      }
      if (prompt === '崩溃') {
        console.error('模拟管道崩溃');
        process.exit(8);
      }
      const turnId = 'turn-' + ++sequence;
      turns.set(threadId, { id: turnId, prompt });
      // 模拟服务端已经执行写入、仅发出启动通知而丢失启动响应的情况。
      if (prompt === '启动响应丢失') {
        send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
        continue;
      }
      if (prompt === '等待写入' || prompt === '等待拒绝写入') {
        fs.writeFileSync(path.join(params.cwd, 'tracked.txt'), 'interrupted');
      }
      // 延迟启动响应以覆盖任务已经下发但仍未获得轮次编号的取消窗口。
      if (prompt === '等待启动') await new Promise((resolve) => setTimeout(resolve, 500));
      send({ id, result: { turn: { id: turnId, status: 'inProgress' } } });
      if (prompt === '额度') {
        send({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 78 }, planType: 'plus' } } });
      }
      if (prompt === '审批') {
        send({ id: 'approval-' + threadId, method: 'item/commandExecution/requestApproval', params: { threadId, turnId } });
        continue;
      }
      if (prompt.startsWith('等待')) continue;
      if (prompt === '补丁失败') {
        for (const status of ['inProgress', 'failed', 'declined']) {
          const item = { type: 'fileChange', status, changes: [{ path: 'unapplied.txt' }] };
          send({ method: status === 'inProgress' ? 'item/started' : 'item/completed', params: { threadId, turnId, item } });
        }
      }
      if (prompt === '流式') {
        for (const delta of ['逐段', '回复']) send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta } });
        send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { last: { totalTokens: 123 } } } });
        complete(threadId);
        continue;
      }
      if (prompt.endsWith('修改文件')) {
        fs.writeFileSync(path.join(params.cwd, 'tracked.txt'), 'after');
        send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'fileChange', status: 'completed', changes: [{ path: 'tracked.txt' }] } } });
        send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'commandExecution', command: 'git status' } } });
      }
      complete(threadId, params.outputSchema ? JSON.stringify({ ok: true }) : '完成-' + prompt);
    } else if (method === 'turn/steer') {
      if (prompt === '竞态') {
        complete(threadId, '原始结果');
        send({ id, error: { message: 'turn finished' } });
      } else {
        send({ id, result: {} });
        if (prompt === '结束') complete(threadId, '收到-' + turns.get(threadId).prompt);
      }
    } else if (method === 'turn/interrupt') {
      const original = turns.get(threadId).prompt;
      if (original === '启动响应丢失') {
        send({ id, error: { message: '尚未确认停止' } });
        setTimeout(() => complete(threadId, '', 'interrupted'), 450);
        continue;
      }
      if (original === '等待超时') continue;
      if (original.startsWith('等待拒绝')) send({ id, error: { message: '无法中断' } });
      else if (original === '等待响应') send({ id, result: {} });
      else complete(threadId, '', 'interrupted');
    } else if (!method && msg.error && String(id).startsWith('approval-')) {
      complete(id.slice(9), '已拒绝');
    }
  }
  log({ method: 'stdin/end' });
} else if (args[0] === 'app-server') {
  if (process.env.MOCK_PROBE_ERROR) process.exit(7);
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
    // 记录子进程实际收到的内容，避免仅检查任务快照而漏掉标准输入传输错误。
    fs.writeFileSync(path.join(home, 'review-stdin.txt'), prompt);
    console.log('审查结束');
  } else {
    // 为同一目录的不同会话生成可区分的线程号，便于核对返工继承来源。
    const thread = prompt.startsWith('thread-') ? prompt : 'test-thread';
    console.log(JSON.stringify({ type: 'thread.started', thread_id: thread }));
    if (prompt === 'slow') await new Promise((resolve) => setTimeout(resolve, 1600));
    // 测试端通过同名文件放行任务，避免依赖机器速度猜测并发完成顺序。
    if (prompt.startsWith('hold-')) {
      const deadline = Date.now() + 15000;
      while (!fs.existsSync(path.join(home, prompt))) {
        if (Date.now() > deadline) throw new Error('测试未释放任务');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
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
 * @returns {object} 提供请求、立即关闭和等待子进程退出的客户端句柄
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

  /**
   * 关闭输入并等待服务及其子进程释放工作目录。
   * Windows 上 taskkill 与目标进程均可能晚于取消响应退出。
   * @returns {Promise<void>} 服务退出后完成
   */
  async function drain() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once('close', resolve));
    child.stdin.end();
    const timer = setTimeout(close, 20000);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
      rl.close();
    }
  }

  return { request, close, drain };
}

/**
 * 创建隔离的 MCP 测试环境，退出时关闭服务并回收临时 CLI 和数据目录。
 * @param {object} t 测试上下文
 * @param {object|null} appEnv 长连接替身配置，省略时固定旧引擎以核对 CLI 参数和调用次数
 * @returns {object} 临时目录和发起工具调用的函数
 */
function createRuntimeFixture(t, appEnv = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-runtime-'));
  if (!appEnv) new ConfigStore(dir).saveConfig({ engine: 'exec' });
  const client = createMcpTestClient(dir, { ...createFixtureCli(dir), ...appEnv, TEMP: dir, TMP: dir, TMPDIR: dir });
  t.after(async () => {
    // 确保异步终止已完成，再删除 CLI 替身所在的临时工作目录。
    await client.drain();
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
    // 普通协议替身位于非仓库目录，仓库护栏用例会显式覆盖或省略该选项。
    if (appEnv && ['codex_exec', 'codex_resume', 'codex_fork'].includes(name)) defaults.skip_git_repo_check = true;
    const response = await client.request('tools/call', { name, arguments: { ...defaults, ...args } });
    assert.equal(response.error, undefined);
    return response.result;
  }
  return { dir, call, drain: client.drain };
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
    cwd: dir, sandbox: 'read-only', prompt: 'legacy', ephemeral: true, engine: 'exec',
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

test('分组和阶段落盘并展示在指挥台，返工继承分组且可显式覆盖', async (t) => {
  const { dir, call } = createRuntimeFixture(t);
  const first = (await call('codex_exec', { prompt: 'read', group_id: ' 项目/auth ', phase: ' discover ' })).structuredContent.job;
  const fix = (await call('codex_resume', { prompt: 'fix', thread_id: first.threadId, phase: 'rework' })).structuredContent.job;
  const last = (await call('codex_resume', { prompt: 'again', use_last: true })).structuredContent.job;
  const moved = (await call('codex_resume', { prompt: 'move', thread_id: first.threadId, group_id: 'other' })).structuredContent.job;
  const review = (await call('codex_review', { group_id: '项目/auth', phase: 'check' })).structuredContent.job;
  const disk = new JobStore(dir);
  assert.deepEqual(disk.listJobsByGroup('项目/auth', 2).map((j) => j.id), [review.id, last.id]);
  const state = await call('app_get_dashboard_state', {
    summary_only: true, selected_job_id: review.id, include_profile: false, include_skills: false,
  });
  for (const [job, group, phase] of [[first, '项目/auth', 'discover'], [fix, '项目/auth', 'rework'],
    [last, '项目/auth', ''], [moved, 'other', ''], [review, '项目/auth', 'check']]) {
    const displayed = state.structuredContent.jobs.find((j) => j.id === job.id);
    assert.equal(Boolean(displayed.isSummary), job !== review);
    for (const current of [job, displayed, disk.getJob(job.id)]) {
      assert.deepEqual([current.groupId, current.phase], [group, phase]);
    }
  }
});

test('按组 any 首次完成即唤醒，重复等待不空转，按列表 all 等到全部结束', async (t) => {
  const { dir, call } = createRuntimeFixture(t);
  const ids = [];
  for (const prompt of ['hold-a', 'hold-b', 'hold-c']) {
    const result = await call('codex_exec', { group_id: 'batch', background: true, prompt });
    ids.push(result.structuredContent.job_id);
  }
  const first = call('codex_job_status', { group_id: 'batch', wait_sec: 5 });
  // 同一连接上的列表响应保证上条等待请求已经注册。
  await call('codex_job_status', {});
  fs.writeFileSync(path.join(dir, 'hold-a'), '');
  const data = (await first).structuredContent;
  assert.equal(data.waitMode, 'any');
  assert.equal(data.timedOut, false);
  assert.equal(data.summary.running, 2);
  assert.equal(data.summary.completed, 1);
  assert.equal(data.jobs.find((j) => j.id === ids[0]).ackedStatus, 'completed');
  for (const selector of [{ group_id: 'batch' }, { job_ids: ids }]) {
    const next = await call('codex_job_status', { ...selector, wait_sec: 0.06, wait_mode: 'any' });
    assert.equal(next.structuredContent.timedOut, true);
  }
  const all = call('codex_job_status', {
    job_ids: [...ids, ids[0], ' ', 'missing'], wait_mode: 'all', wait_sec: 5,
  });
  await call('codex_job_status', {});
  fs.writeFileSync(path.join(dir, 'hold-b'), '');
  const partial = await call('codex_job_status', { group_id: 'batch', wait_mode: 'all', wait_sec: 0.1 });
  assert.equal(partial.structuredContent.timedOut, true);
  fs.writeFileSync(path.join(dir, 'hold-c'), '');
  const result = (await all).structuredContent;
  assert.equal(result.timedOut, false);
  assert.equal(result.summary.completed, 3);
  assert.deepEqual(result.missingJobIds, ['missing']);
  assert.deepEqual(result.jobs.map((job) => job.id), ids);
  assert.ok(result.jobs.every((job) => job.ackedStatus === 'completed'));
  const subset = await call('codex_job_status', { group_id: 'batch', job_ids: [ids[1], 'missing'] });
  assert.deepEqual(subset.structuredContent.jobs.map((job) => job.id), [ids[1]]);
});

test('新停滞只唤醒 any，all 继续等待，超时和完成后清理全部回调', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-wait-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JobStore(dir);
  const ids = [store.createJob({}).id, store.createJob({}).id];
  store.markStalled(ids[0], 90);
  assert.equal((await store.waitForJobs(ids, 0.03)).timedOut, true);
  assert.equal(store.waiters.size, 0);
  const all = store.waitForJobs(ids, 2, 'all');
  const any = store.waitForJobs(ids, 2);
  store.touchActivity(ids[0]);
  store.markStalled(ids[0], 90);
  const stalled = await any;
  assert.equal(stalled.timedOut, false);
  assert.equal(stalled.summary.stalled, 1);
  assert.equal(store.waiters.get(ids[0]).size, 1);
  assert.equal(store.ackJobsNotifications(ids)[0].ackedStallCount, 2);
  store.finishJob(ids[1], 'completed');
  store.finishJob(ids[0], 'failed');
  const finished = await all;
  assert.equal(finished.timedOut, false);
  assert.equal(finished.summary.failed, 1);
  assert.equal(store.waiters.size, 0);
});

test('批量取消只向运行中的目标进程发送一次终止请求，Windows 同时指定整棵进程树', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cancel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JobStore(dir);
  const ids = [store.createJob({}).id, store.createJob({}).id, store.createJob({}).id];
  const killed = [];
  store.finishJob(ids[2], 'completed');
  // 只检查系统调用参数，不对机器上的真实进程执行终止操作。
  const mockSpawn = t.mock.method(childProcess, 'spawn', () => ({}));
  syncBuiltinESMExports();
  try {
    for (const [i, id] of ids.entries()) {
      store.attachProcess(id, { pid: 900001 + i, kill: (signal) => killed.push([i, signal]) });
    }
    store.cancelJobs([...ids, ids[0], 'missing']);
    if (process.platform === 'win32') {
      assert.deepEqual(mockSpawn.mock.calls.map((c) => c.arguments.slice(0, 2)), [
        ['taskkill', ['/PID', '900001', '/T', '/F']], ['taskkill', ['/PID', '900002', '/T', '/F']],
      ]);
    } else {
      assert.deepEqual(killed, [[0, 'SIGTERM'], [1, 'SIGTERM']]);
    }
  } finally {
    mockSpawn.mock.restore();
    syncBuiltinESMExports();
  }
});

test('按组取消只终止运行中任务，按列表报告跳过与缺失，单任务仍为 cancelled', async (t) => {
  const { dir, call } = createRuntimeFixture(t);
  const done = (await call('codex_exec', { prompt: 'fast', group_id: 'stop' })).structuredContent.job_id;
  const ids = [];
  for (const group_id of ['stop', 'stop', 'keep', 'keep']) {
    const job = await call('codex_exec', { group_id, prompt: 'hold-stop', background: true });
    ids.push(job.structuredContent.job_id);
  }
  for (const args of [{}, { group_id: '  ' }, { job_ids: [] }, { group_id: 'stop', job_id: ids[0] }]) {
    assert.equal((await call('codex_job_cancel', args)).isError, true);
  }
  const batch = (await call('codex_job_cancel', { group_id: 'stop' })).structuredContent;
  assert.deepEqual([batch.groupId, batch.total, batch.cancelledCount, batch.skippedCount], ['stop', 3, 2, 1]);
  assert.equal(batch.results.find((item) => item.jobId === done).status, 'skipped');
  const jobs = (await call('codex_job_status', { job_ids: [done, ...ids] })).structuredContent.jobs;
  assert.deepEqual(jobs.map((j) => j.status), ['completed', 'failed', 'failed', 'running', 'running']);
  const list = await call('codex_job_cancel', { job_ids: [ids[2], ids[2], done, 'unknown'] });
  assert.deepEqual(list.structuredContent.results.map((r) => r.status), ['cancelled', 'skipped', 'not_found']);
  const single = (await call('codex_job_cancel', { job_id: ids[3] })).structuredContent;
  assert.equal(single.cancelled, true);
  assert.equal(single.job.status, 'cancelled');
  // 受限 Windows 环境可能拒绝 taskkill，断言结束后主动放行残留的 CLI 替身。
  fs.writeFileSync(path.join(dir, 'hold-stop'), '');
});

test('同目录同时派发只启动一个写任务，显式放行、只读、审查和隔离写入可并发', async (t) => {
  const { dir, call } = createRuntimeFixture(t);
  const write = { prompt: 'hold-write', sandbox: 'workspace-write', background: true, group_id: 'writes' };
  const alias = (process.platform === 'win32' ? dir.toUpperCase().replaceAll('\\', '/') : dir) + '/';
  const [first, second] = await Promise.all([
    call('codex_exec', write), call('codex_exec', { ...write, cwd: alias }),
  ]);
  const id = first.structuredContent.job_id;
  assert.ok(id);
  const resume = { prompt: 'fix', thread_id: 'test-thread', cwd: alias };
  for (const conflict of [second, await call('codex_resume', resume)]) {
    assert.equal(conflict.isError, true);
    assert.equal(conflict.structuredContent.error, 'CONCURRENT_WRITE_CONFLICT');
    assert.equal(conflict.structuredContent.conflictJobId, id);
    assert.equal(conflict.structuredContent.conflictGroupId, 'writes');
    assert.match(conflict.content[0].text, /等待.*worktree: true.*read-only/);
  }
  assert.equal((await call('codex_job_status', {})).structuredContent.jobs.length, 1);
  // 保持原任务运行，逐一验证每种允许并发的请求确实启动并完成。
  for (const [name, args] of [
    ['codex_exec', { sandbox: 'workspace-write', allow_concurrent_write: true }],
    ['codex_resume', { ...resume, allow_concurrent_write: true }],
    ['codex_exec', { sandbox: 'read-only' }],
    ['codex_exec', { sandbox: 'workspace-write', worktree: true }],
    ['codex_review', {}],
  ]) {
    const allowed = await call(name, { prompt: 'fast', ...args });
    assert.equal(allowed.structuredContent.job?.status, 'completed', allowed.content[0].text);
  }
  fs.writeFileSync(path.join(dir, 'hold-write'), '');
  const result = await call('codex_job_status', { group_id: 'writes', wait_mode: 'all', wait_sec: 5 });
  assert.equal(result.structuredContent.summary.running, 0);
  assert.equal(readFixtureCalls(dir).filter((args) => !args.includes('--help')).length, 6);
});

test('真实目录、点路径、父目录和目录链接共享写入启动锁与运行占用', async (t) => {
  const { dir, call } = createRuntimeFixture(t);
  const cwd = path.join(dir, 'project');
  const link = path.join(dir, 'alias');
  fs.mkdirSync(path.join(cwd, 'sub'), { recursive: true });
  fs.symlinkSync(cwd, link, process.platform === 'win32' ? 'junction' : 'dir');
  // 直接拼接以保留 . 和 ..，避免测试端提前把待测路径折叠。
  const aliases = [link, cwd + '/.', cwd + '/sub/..'];
  for (const alias of aliases) assert.equal(normalizeWritePath(alias), normalizeWritePath(cwd));
  assert.equal(normalizeWritePath(cwd + '/missing/../future'), normalizeProjectPath(path.resolve(cwd, 'future')));
  const args = { sandbox: 'workspace-write', background: true, prompt: 'hold-realpath' };
  try {
    const [first, ...others] = await Promise.all([cwd, ...aliases].map((target) =>
      call('codex_exec', { ...args, cwd: target })));
    const id = first.structuredContent.job_id;
    assert.ok(id);
    // 建档后再单独请求，验证运行期的冲突检查也使用真实路径。
    others.push(await call('codex_exec', { ...args, cwd: link }));
    for (const result of others) {
      assert.equal(result.structuredContent.error, 'CONCURRENT_WRITE_CONFLICT');
      assert.equal(result.structuredContent.conflictJobId, id);
    }
    assert.equal((await call('codex_job_status', {})).structuredContent.jobs.length, 1);
  } finally {
    fs.writeFileSync(path.join(dir, 'hold-realpath'), '');
  }
});

test('单次和批量取消保留写入占用，退出码、信号或超时才释放，隔离任务除外', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-exit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JobStore(dir);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // 用事件替身控制信号与实际退出之间的间隔，不调用系统命令终止真实进程。
  const mockSpawn = t.mock.method(childProcess, 'spawn', () => new EventEmitter());
  syncBuiltinESMExports();
  try {
    /**
     * 创建受控子进程并取消任务，返回用于模拟后续退出事件的句柄与任务号。
     * @param {object} options 任务沙箱和隔离选项
     * @param {boolean} batch 是否通过批量入口取消
     * @returns {object} 进程替身及被取消的任务编号
     */
    function cancel(options, batch) {
      const { id } = store.createJob({ cwd: dir, ...options });
      const child = Object.assign(new EventEmitter(), {
        pid: 900001, exitCode: null, signalCode: null, kill: () => true,
      });
      store.attachProcess(id, child);
      if (batch) store.cancelJobs([id]);
      else store.cancelJob(id);
      assert.equal(store.getJob(id).status, batch ? 'failed' : 'cancelled');
      return { child, id };
    }
    const single = cancel({}, false);
    single.child.emit('exit');
    assert.equal(store.findConflictingWriteJob(dir + '/.').id, single.id);
    const batch = cancel({}, true);
    single.child.exitCode = 0;
    single.child.emit('close');
    assert.equal(single.child.listenerCount('exit'), 0);
    assert.equal(store.findConflictingWriteJob(dir).id, batch.id);
    // 主动删除已结束的历史也不能抹去尚未退出的进程占用。
    store.deleteJob(batch.id);
    assert.equal(store.findConflictingWriteJob(dir).id, batch.id);
    batch.child.signalCode = 'SIGTERM';
    batch.child.emit('exit');
    assert.equal(batch.child.listenerCount('close'), 0);
    assert.equal(store.findConflictingWriteJob(dir), null);
    const stuck = cancel({}, false);
    t.mock.timers.tick(9999);
    assert.equal(store.findConflictingWriteJob(dir).id, stuck.id);
    t.mock.timers.tick(1);
    assert.equal(store.findConflictingWriteJob(dir), null);
    assert.equal(stuck.child.listenerCount('exit') + stuck.child.listenerCount('close'), 0);
    cancel({ sandbox: 'read-only' }, true);
    cancel({ worktree: true }, false);
    assert.equal(store.findConflictingWriteJob(dir), null);
  } finally {
    mockSpawn.mock.restore();
    syncBuiltinESMExports();
  }
});

test('resume 省略线程、空白线程或显式 use_last 时与 CLI 一致继承同一会话', async (t) => {
  const { dir, call } = createRuntimeFixture(t);
  for (const name of ['old', 'new']) {
    await call('codex_exec', {
      prompt: 'thread-' + name, group_id: name, conversation_id: 'conv-' + name,
      conversation_title: 'title-' + name, project_name: 'project-' + name,
    });
  }
  for (const args of [{}, { thread_id: '   ' }, { thread_id: 'thread-old', use_last: true },
    { thread_id: 'thread-old', use_last: false }]) {
    const useLast = args.use_last !== false;
    const name = useLast ? 'new' : 'old';
    const result = await call('codex_resume', { ...args, prompt: 'thread-' + name });
    const job = result.structuredContent.job;
    assert.deepEqual([job.groupId, job.conversationId, job.conversationTitle, job.projectName],
      [name, 'conv-' + name, 'title-' + name, 'project-' + name]);
    assert.deepEqual(readFixtureCalls(dir).at(-1).slice(-2), [useLast ? '--last' : 'thread-old', '-']);
  }
  // 最新线程未绑定对话时，不应把旧线程的对话与新线程的组拼在一起。
  await call('codex_exec', { prompt: 'thread-unbound', group_id: 'unbound' });
  const last = (await call('codex_resume', { prompt: 'again' })).structuredContent.job;
  assert.deepEqual([last.groupId, last.conversationId], ['unbound', '']);
});

test('超过 50 条历史时，单任务与联合等待都能取得被裁剪任务的终态和确认快照', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-retention-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JobStore(dir);
  const old = store.createJob({}).id;
  const single = store.waitForJob(old, 10);
  const batch = store.waitForJobs([old], 10, 'all', true);
  // 让该任务跌出历史窗口，再完成它，模拟长期运行的后台任务。
  for (let i = 0; i < 51; i++) store.createJob({ sandbox: 'read-only' });
  assert.ok(!store.listJobs().some((job) => job.id === old));
  store.finishJob(old, 'completed', { lastMessage: '长任务完成' });
  assert.equal((await single).lastMessage, '长任务完成');
  const result = await batch;
  assert.deepEqual(result.missingJobIds, []);
  assert.equal(result.jobs[0].ackedStatus, 'completed');
  assert.equal(result.summary.completed, 1);
  assert.equal(store.waiters.size, 0);
  assert.equal(store.getJob(old), null);
  assert.equal(JSON.parse(fs.readFileSync(store.filePath, 'utf8')).length, 50);
});

test('批量状态的文本、明细与统计使用 ACK 时的最终快照', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-summary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 只在隔离服务进程中模拟确认前一刻的状态变化，稳定复现旧版先汇总后确认的竞态。
  const script = `
    import { JobStore } from './server/job-store.mjs';
    const ack = JobStore.prototype.ackJobsNotifications;
    /** 在批量确认前令指定任务进入终态和停滞，返回真实的已读快照。 */
    JobStore.prototype.ackJobsNotifications = function (ids) {
      this.finishJob(ids[0], 'completed');
      this.markStalled(ids[1], 90);
      return ack.call(this, ids);
    };
    const wait = JobStore.prototype.waitForJobs;
    /** 为本次等待创建两个运行中的目标，返回原始等待结果。 */
    JobStore.prototype.waitForJobs = function (ids, ...args) {
      return wait.call(this, ids.map(() => this.createJob({}).id), ...args);
    };
    await import('./server/index.mjs');
  `;
  const response = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: PLUGIN_ROOT, env: { ...process.env, CODEX_BRIDGE_DATA_DIR: dir },
    encoding: 'utf8', timeout: 10000, windowsHide: true,
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'codex_job_status', arguments: { job_ids: ['a', 'b'] } } }) + '\n',
  });
  assert.equal(response.status, 0, response.stderr);
  const { result } = JSON.parse(response.stdout);
  const { jobs, summary } = result.structuredContent;
  assert.deepEqual(jobs.map((job) => job.ackedStatus), ['completed', 'stalled']);
  assert.deepEqual(summary, { total: 2, running: 1, completed: 1, failed: 0, cancelled: 0, stalled: 1 });
  assert.match(result.content[0].text, /running 1，completed 1，failed 0，cancelled 0，stalled 1/);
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

test('buildCodexArgs 应按是否有审查指令互斥使用原生范围参数和标准输入', () => {
  for (const [options, flags] of [
    [{ reviewMode: 'uncommitted' }, ['--uncommitted']],
    [{ reviewMode: 'base', baseBranch: 'main' }, ['--base', 'main']],
    [{ reviewMode: 'commit', commitSha: 'abc1234' }, ['--commit', 'abc1234']],
  ]) {
    const params = { kind: 'review', ...options };
    assert.deepEqual(buildCodexArgs({ ...params, hasPrompt: false }), ['review', ...flags]);
    assert.deepEqual(buildCodexArgs({ ...params, hasPrompt: true }), ['review', '-']);
  }
});

test('codex_review 应在标准输入中保留审查范围和默认规则或自定义要求', async (t) => {
  const { dir, call } = createRuntimeFixture(t);
  const rulesDir = path.join(dir, '.agents', 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });
  fs.writeFileSync(path.join(rulesDir, 'review.md'), '---\ntrigger: always_on\n---\n检查权限边界。');
  // undefined 会在 JSON 序列化时省略，覆盖测试客户端默认关闭规则注入的设置。
  const uncommitted = /^审查范围：.*未提交.*staged.*unstaged.*untracked/;
  for (const [options, scope, requirement] of [
    [{ inject_rules: undefined }, uncommitted, '检查权限边界。'],
    [{ prompt: '检查异常处理。' }, uncommitted, '检查异常处理。'],
    [{ mode: 'base', base_branch: 'main', prompt: '检查兼容性。' }, /^审查范围：.*基准分支 main/, '检查兼容性。'],
    [{ mode: 'commit', commit_sha: 'abc1234', prompt: '检查回归。' }, /^审查范围：.*提交 abc1234/, '检查回归。'],
  ]) {
    const result = await call('codex_review', options);
    assert.equal(result.structuredContent.status, 'completed', result.content[0].text);
    const args = readFixtureCalls(dir).at(-1);
    assert.equal(args[0], 'review');
    assert.equal(args.at(-1), '-');
    assert.ok(!args.some((arg) => ['--uncommitted', '--base', '--commit'].includes(arg)));
    const stdin = fs.readFileSync(path.join(dir, 'review-stdin.txt'), 'utf8');
    assert.match(stdin, scope);
    assert.ok(stdin.includes(requirement), stdin);
  }
});

test('buildCodexArgs 应正确构造 exec / resume 参数并强制 stdin 传参', () => {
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
    // 原有 12 个工具保持可用，另有分叉、纠偏、仅 UI 认领绑定与存储目录配置四个入口。
    const extraTools = ['codex_fork', 'codex_job_steer', 'app_bind_job_conversation', 'app_set_data_dir'];
    assert.equal(
      tools.filter((tool) => !extraTools.includes(tool.name)).length,
      12,
    );
    assert.equal(tools.length, 16);
    for (const name of extraTools) {
      assert.ok(tools.some((tool) => tool.name === name));
    }
    const bindTool = tools.find((tool) => tool.name === 'app_bind_job_conversation');
    assert.deepEqual(bindTool._meta.ui.visibility, ['app']);
    const storageTool = tools.find((tool) => tool.name === 'app_set_data_dir');
    assert.deepEqual(storageTool._meta.ui.visibility, ['app']);
    for (const name of ['codex_exec', 'codex_resume']) {
      assert.deepEqual(tools.find((tool) => tool.name === name).inputSchema.properties.engine.enum, ['auto', 'app-server', 'exec']);
    }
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

test('热连接查询失败时先用一次性探测，再回退本地会话快照', async (t) => {
  for (const probeFailure of ['', '1']) {
    const { dir, call } = createRuntimeFixture(t, { MOCK_RATE_ERROR: '1', MOCK_PROBE_ERROR: probeFailure });
    fs.mkdirSync(path.join(dir, 'sessions'));
    fs.writeFileSync(path.join(dir, 'sessions', 'sample.jsonl'), JSON.stringify({
      payload: { rate_limits: { primary: { used_percent: 66 } } },
    }));
    await call('codex_exec', { prompt: '预热' });
    const result = await call('app_refresh_usage', {});
    assert.equal(result.structuredContent.codexProfile.usage.primary.usedPercent, probeFailure ? 66 : 12);
    assert.equal(readRpc(dir, 'account/rateLimits/read').length, 1);
    assert.deepEqual(readFixtureCalls(dir).at(-1), ['app-server']);
  }
});

test('轮次启动中拒绝提前纠偏，取消等待编号并优先发送中断', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  const response = await call('codex_exec', { prompt: '等待启动', background: true });
  const job_id = response.structuredContent.job_id;
  await eventually(() => readRpc(dir, 'turn/start').length);
  const early = await call('codex_job_steer', { job_id, prompt: '过早' });
  assert.match(early.content[0].text, /没有活跃轮次.*codex_resume/);
  const cancel = await call('codex_job_cancel', { job_id });
  const { job } = cancel.structuredContent;
  assert.equal(job.status, 'cancelled');
  assert.ok(job.turnId);
  assert.deepEqual(readRpc(dir, 'turn/interrupt')[0].params, { threadId: job.threadId, turnId: job.turnId });
});

test('共享连接静默检测可提前唤醒或自动中断，宿主关闭输入时收敛活跃任务', async (t) => {
  const { dir, call, drain } = createRuntimeFixture(t, {});
  const active = await activeJob(call, '等待宿主退出');
  await drain();
  assert.equal(readRpc(dir, 'stdin/end').length, 1);
  const stopped = JSON.parse(fs.readFileSync(path.join(dir, 'jobs.json'), 'utf8')).find((job) => job.id === active.id);
  assert.equal(stopped.status, 'failed');
  assert.match(stopped.error, /MCP 服务退出/);

  // 直接注入毫秒级阈值，在隔离的替身上验证告警和自动取消两种策略。
  const original = process.env.CODEX_APP_SERVER_IDLE_MS;
  process.env.CODEX_APP_SERVER_IDLE_MS = '50';
  t.after(() => {
    if (original === undefined) delete process.env.CODEX_APP_SERVER_IDLE_MS;
    else process.env.CODEX_APP_SERVER_IDLE_MS = original;
  });
  const store = new JobStore(dir);
  const options = {
    engine: 'app-server', prompt: '等待静默', sandbox: 'read-only', cwd: dir, slimRuntime: false, skipGitRepoCheck: true,
    _stallCheckIntervalMs: 20, _idleTimeoutMs: 150,
    /** 用测试目录中的协议替身接收实际启动参数，返回独立的子进程句柄。 */
    _spawnFn: (args) => spawn(process.execPath, [path.join(dir, 'fixture.mjs'), ...args], {
      env: { ...process.env, CODEX_HOME: dir }, windowsHide: true,
    }),
  };
  const pending = await executeCodexTask({ ...options, background: true }, store);
  const stalled = await store.waitForJob(pending.id, 3);
  assert.equal(stalled.stalled, true);
  assert.equal(stalled.status, 'running');
  const failed = await executeCodexTask({ ...options, autoCancelOnStall: true }, store);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /静默超过/);
  assert.equal(store.getJob(pending.id).status, 'running');
  await store.cancelJob(pending.id);
  await eventually(() => readRpc(dir, 'stdin/end').length === 2);
  assert.equal(readRpc(dir, 'turn/interrupt').length, 2);
});

test('异常退出使并发轮次和待决请求全部失败，保留诊断并释放写锁后可重建', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  const a = await activeJob(call, '等待崩溃', { sandbox: 'workspace-write' });
  const b = await activeJob(call, '等待崩溃');
  const crashed = await call('codex_exec', { prompt: '崩溃' });
  assert.equal(crashed.structuredContent.job.status, 'failed');
  const { jobs } = (await call('codex_job_status', { job_ids: [a.id, b.id], wait_mode: 'all', wait_sec: 2 })).structuredContent;
  assert.equal(jobs.length, 2);
  for (const job of jobs) {
    assert.equal(job.status, 'failed');
    assert.match(job.error, /连接断开.*模拟管道崩溃/);
  }
  const retry = await call('codex_exec', { prompt: '重建', sandbox: 'workspace-write' });
  assert.equal(retry.structuredContent.job?.status, 'completed', retry.content[0].text);
  assert.equal(readRpc(dir, 'initialize').length, 2);
});

test('单次软中断接受结束通知或成功响应，失败及超时本地取消，批量取消保留失败状态', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  const other = await activeJob(call, '等待同组', { group_id: 'stop' });
  for (const prompt of ['等待通知', '等待响应', '等待拒绝', '等待超时']) {
    const job = await activeJob(call, prompt, { sandbox: 'workspace-write' });
    const cancel = await call('codex_job_cancel', { job_id: job.id });
    const result = cancel.structuredContent.job;
    assert.deepEqual([result.status, result.threadId, result.turnId], ['cancelled', job.threadId, job.turnId]);
    assert.deepEqual(readRpc(dir, 'turn/interrupt').at(-1).params, { threadId: job.threadId, turnId: job.turnId });
    if (['等待拒绝', '等待超时'].includes(prompt)) {
      assert.ok(result.events.some((e) => e.type === 'warning' && /软中断失败/.test(e.title)));
    }
  }
  const last = await activeJob(call, '等待同组写入', { group_id: 'stop', sandbox: 'workspace-write' });
  const batch = (await call('codex_job_cancel', { group_id: 'stop' })).structuredContent;
  assert.equal(batch.cancelledCount, 2);
  assert.ok(batch.results.every((r) => r.job.status === 'failed'));
  assert.deepEqual(new Set(batch.results.map((r) => r.job.threadId)), new Set([other.threadId, last.threadId]));
  assert.equal(readRpc(dir, 'turn/interrupt').length, 6);
  assert.equal(readFixtureCalls(dir).length, 1);
  const next = await call('codex_exec', { prompt: '写锁已释放', sandbox: 'workspace-write' });
  assert.equal(next.structuredContent.job.status, 'completed');
});

test('分叉按两种来源拦截临时父线程，临时子线程附加 excludeTurns，支持同步转后台和写锁放行', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  const parent = (await call('codex_exec', { prompt: '父会话' })).structuredContent.job;
  const source = { thread_id: parent.threadId, prompt: '分叉', sandbox: 'workspace-write', inject_rules: false };
  const writer = await activeJob(call, '等待并发写', { sandbox: 'workspace-write' });
  const conflict = await call('codex_fork', source);
  assert.equal(conflict.structuredContent.error, 'CONCURRENT_WRITE_CONFLICT');
  assert.equal(conflict.structuredContent.conflictJobId, writer.id);
  assert.equal(readRpc(dir, 'thread/fork').length, 0);
  const fork = await call('codex_fork', { ...source, allow_concurrent_write: true, ephemeral: true });
  const child = fork.structuredContent.job;
  assert.equal(child?.status, 'completed', fork.content[0].text);
  assert.notEqual(child.threadId, parent.threadId);
  assert.deepEqual([child.parentThreadId, child.cwd, child.ephemeral], [parent.threadId, dir, true]);
  const params = readRpc(dir, 'thread/fork')[0].params;
  assert.deepEqual([params.threadId, params.ephemeral, params.excludeTurns, params.approvalPolicy], [parent.threadId, true, true, 'never']);
  for (const selector of [{ job_id: child.id }, { thread_id: child.threadId }]) {
    const result = await call('codex_fork', { ...selector, prompt: '不允许' });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /临时会话.*rollout.*无法分叉/);
  }
  for (const args of [{}, { job_id: parent.id, thread_id: parent.threadId }, { job_id: 'missing' }]) {
    assert.equal((await call('codex_fork', { ...args, prompt: '非法来源' })).isError, true);
  }
  assert.equal(readRpc(dir, 'thread/fork').length, 1);
  await call('codex_job_cancel', { job_id: writer.id });
  const pending = await call('codex_fork', { ...source, prompt: '等待交接', group_id: 'fork-group', phase: '验证', sync_wait_sec: 1 });
  const handed = pending.structuredContent.job;
  assert.deepEqual([handed.status, handed.handoffToBackground, handed.phase, handed.groupId], ['running', true, '验证', 'fork-group']);
  assert.equal(readRpc(dir, 'thread/fork').at(-1).params.excludeTurns, undefined);
  await call('codex_job_cancel', { job_id: handed.id });
});

test('按任务分叉在真实 Git 工作树内执行，主目录分叉保留规则、原生契约和快照回滚', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(path.join(cwd, '.agents', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.agents', 'rules', 'safety.md'), '---\ntrigger: always_on\n---\n遵循分叉规则。');
  const file = path.join(cwd, 'tracked.txt');
  fs.writeFileSync(file, 'before');
  // 只在临时仓库建立基线，禁止修改调用者的全局 Git 身份或工作树。
  for (const args of [['init'], ['add', '.'], ['-c', 'user.name=fixture', '-c', 'user.email=test@example.org', 'commit', '-m', 'base']]) {
    const result = spawnSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  const parent = (await call('codex_exec', { cwd, prompt: '父线程' })).structuredContent.job;
  const options = { job_id: parent.id, prompt: '修改文件', inject_rules: true, sandbox: 'workspace-write', schema_preset: 'code-change' };
  const isolated = await call('codex_fork', { ...options, worktree: true });
  const job = isolated.structuredContent.job;
  assert.equal(job?.status, 'completed', isolated.content[0].text);
  assert.notEqual(job.cwd, cwd);
  assert.equal(job.worktree, true);
  assert.equal(job.parentThreadId, parent.threadId);
  assert.equal(fs.readFileSync(path.join(job.cwd, 'tracked.txt'), 'utf8'), 'after');
  assert.equal(fs.readFileSync(file, 'utf8'), 'before');
  assert.deepEqual(job.changedFiles, ['tracked.txt']);
  assert.deepEqual(job.commandsRun, ['git status']);
  assert.deepEqual(job.structuredResult, { ok: true });
  assert.match(job.gitDiffStat, /tracked.txt/);
  const fork = readRpc(dir, 'thread/fork').at(-1).params;
  const turn = readRpc(dir, 'turn/start').at(-1).params;
  assert.deepEqual([fork.cwd, turn.cwd, turn.threadId, turn.sandboxPolicy.type], [job.cwd, job.cwd, job.threadId, 'workspaceWrite']);
  assert.match(turn.input[0].text, /遵循分叉规则/);
  assert.ok(turn.outputSchema);
  const direct = (await call('codex_fork', options)).structuredContent.job;
  assert.equal(direct.cwd, cwd);
  assert.ok(direct.checkpoint?.headSha);
  assert.equal(fs.readFileSync(file, 'utf8'), 'after');
  const rollback = await call('codex_job_rollback', { job_id: direct.id });
  assert.equal(rollback.structuredContent.rolledBack, true, rollback.content[0].text);
  assert.equal(fs.readFileSync(file, 'utf8'), 'before');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'jobs.json'), 'utf8')).find((j) => j.id === job.id);
  assert.deepEqual([saved.engine, saved.parentThreadId, saved.turnId], ['app-server', parent.threadId, job.turnId]);
});

/** 读取指定临时目录中已写完的协议行，可按方法名筛选，返回请求序列。 */
function readRpc(dir, method) {
  const file = path.join(dir, 'rpc.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(0, -1)
    .map((line) => JSON.parse(line)).filter((msg) => !method || method === msg.method);
}

/** 重试读取指定状态，返回首次满足条件的快照，避免按机器速度猜测异步进度。 */
async function eventually(read) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail('未在限定时间内观察到预期状态');
}

/** 通过工具调用派发可控的后台任务，返回已取得轮次编号的任务快照。 */
async function activeJob(call, prompt, args = {}) {
  const response = await call('codex_exec', { background: true, prompt, ...args });
  assert.ok(response.structuredContent.job_id, response.content[0].text);
  return eventually(async () => {
    const result = await call('codex_job_status', { job_id: response.structuredContent.job_id });
    const { job } = result.structuredContent;
    assert.equal(job.status, 'running', job.error);
    return job.turnId && job;
  });
}

/** 在测试目录建立包含已跟踪子目录的仓库，返回基线目录和文件路径。 */
function createEngineRepo(dir) {
  const root = path.join(dir, 'repo');
  const cwd = path.join(root, 'packages', 'example');
  fs.mkdirSync(cwd, { recursive: true });
  const file = path.join(cwd, 'tracked.txt');
  fs.writeFileSync(file, 'before');
  for (const args of [['init'], ['add', '.'], ['-c', 'user.name=fixture', '-c', 'user.email=test@example.org', 'commit', '-m', 'base']]) {
    const result = spawnSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  return { root, cwd, file };
}

test('启动响应超时后按实时轮次编号中断，拒绝中断时保留写锁直至收到结束通知', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-start-timeout-'));
  const previous = process.env.CODEX_APP_SERVER_IDLE_MS;
  process.env.CODEX_APP_SERVER_IDLE_MS = '80';
  const env = createFixtureCli(dir);
  const store = new JobStore(dir);
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_APP_SERVER_IDLE_MS;
    else process.env.CODEX_APP_SERVER_IDLE_MS = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const job = await executeCodexTask({
    cwd: dir, engine: 'app-server', prompt: '启动响应丢失', sandbox: 'workspace-write',
    background: true, skipGitRepoCheck: true, _turnStartTimeoutMs: 300,
    /** 以真实管道运行隔离替身，仅缩短启动响应的等待时间。 */
    _spawnFn: (args) => spawn(process.execPath, [path.join(dir, 'fixture.mjs'), ...args], {
      env: { ...process.env, ...env }, windowsHide: true,
    }),
  }, store);
  const live = await eventually(() => store.getJob(job.id).turnId && store.getJob(job.id));
  assert.ok(store.getTurnControl(job.id).active());
  const interrupt = await eventually(() => readRpc(dir, 'turn/interrupt')[0]);
  assert.deepEqual(interrupt.params, { threadId: live.threadId, turnId: live.turnId });
  await eventually(() => store.getJob(job.id).events.some((e) => e.title.includes('保留写锁')));
  assert.equal(store.findConflictingWriteJob(dir).id, job.id);
  const stopped = await store.waitForJob(job.id, 3);
  assert.equal(stopped.status, 'failed');
  assert.match(stopped.error, /turn\/start.*超时/);
  assert.equal(store.findConflictingWriteJob(dir), null);
  await eventually(() => readRpc(dir, 'stdin/end').length);
});

test('精简与标准连接独立握手，同配置并发复用且不会相互覆盖', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  const modes = [true, false, false, true];
  const jobs = await Promise.all(modes.map((slim_runtime, i) => activeJob(call, '等待模式' + i, { slim_runtime })));
  assert.deepEqual(jobs.map((job) => job.slimRuntime), modes);
  assert.equal(readRpc(dir, 'initialize').length, 2);
  assert.deepEqual(readFixtureCalls(dir).map((args) => args.includes('-c')).sort(), [false, true]);
  const pids = jobs.map((job) => readRpc(dir, 'turn/start').find((rpc) => rpc.params.threadId === job.threadId).pid);
  assert.equal(pids[0], pids[3]);
  assert.equal(pids[1], pids[2]);
  assert.notEqual(pids[0], pids[1]);
  await call('codex_job_cancel', { job_ids: jobs.map((job) => job.id) });
});

test('宿主在握手期间关闭时不会重试精简参数或降级启动 exec', async (t) => {
  const { dir, call, drain } = createRuntimeFixture(t, { MOCK_INIT: 'pending' });
  const pending = call('codex_exec', { prompt: '不得执行' });
  await eventually(() => readRpc(dir, 'initialize').length);
  await drain();
  assert.match((await pending).content[0].text, /正在关闭/);
  assert.equal(readFixtureCalls(dir).length, 1);
  assert.equal(readRpc(dir, 'thread/start').length, 0);
});

test('长连接在非仓库目录默认拒绝执行、续聊和分叉，只接受明确布尔值放行', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  for (const name of ['codex_exec', 'codex_resume', 'codex_fork']) {
    for (const skip_git_repo_check of [undefined, false, 'false']) {
      const rejected = await call(name, { prompt: '仓库检查', cwd: dir, thread_id: 'external', skip_git_repo_check });
      assert.equal(rejected.isError, true);
      assert.match(rejected.content[0].text, /Git 仓库.*skip_git_repo_check/);
    }
  }
  assert.equal(readRpc(dir).filter((rpc) => rpc.method?.startsWith('thread/')).length, 0);
  const allowed = await call('codex_exec', { prompt: '允许', skip_git_repo_check: true });
  assert.equal(allowed.structuredContent.job.status, 'completed');
});

test('续聊失败不污染最近线程，本地候选失效时仅 use_last 自动查找服务端会话', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  const parent = (await call('codex_exec', { prompt: '可用' })).structuredContent.job;
  const bad = await call('codex_resume', { thread_id: 'missing', prompt: '无效线程' });
  assert.equal(bad.structuredContent.job.status, 'failed');
  assert.equal(bad.structuredContent.job.threadId, '');
  const last = await call('codex_resume', { use_last: true, prompt: '上次' });
  assert.equal(last.structuredContent.job.threadId, parent.threadId);
  assert.equal(readRpc(dir, 'thread/list').length, 0);
  fs.writeFileSync(path.join(dir, 'stale-' + parent.threadId), '');
  const recovered = await call('codex_resume', { use_last: true, prompt: '恢复' });
  assert.equal(recovered.structuredContent.job.threadId, 'external');
  assert.equal(readRpc(dir, 'thread/list').length, 1);
  assert.equal(readRpc(dir, 'thread/resume').at(-1).params.threadId, 'external');
});

test('工作树保留仓库子目录，实际路径阻止并发写入，原目录仍允许写入', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  const { cwd } = createEngineRepo(dir);
  const job = await activeJob(call, '等待隔离', { cwd, sandbox: 'workspace-write', worktree: true });
  assert.notEqual(job.cwd, cwd);
  assert.ok(job.cwd.endsWith(path.join('packages', 'example')));
  assert.equal(readRpc(dir, 'turn/start')[0].params.cwd, job.cwd);
  for (const name of ['codex_exec', 'codex_resume', 'codex_fork']) {
    const conflict = await call(name, {
      prompt: '占用', sandbox: 'workspace-write', worktree: false, thread_id: job.threadId,
      cwd: name === 'codex_fork' ? undefined : job.cwd,
    });
    assert.equal(conflict.structuredContent.error, 'CONCURRENT_WRITE_CONFLICT');
    assert.equal(conflict.structuredContent.conflictJobId, job.id);
  }
  const main = await call('codex_exec', { cwd, prompt: '原目录', sandbox: 'workspace-write' });
  assert.equal(main.structuredContent.job.status, 'completed');
  await call('codex_job_cancel', { job_id: job.id });
  const next = await call('codex_exec', { cwd: job.cwd, prompt: '释放后', sandbox: 'workspace-write' });
  assert.equal(next.structuredContent.job.status, 'completed');
});

test('启动前异常只清理干净工作树，缺失子目录、开线程和分叉失败均不残留注册', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  const { cwd, root } = createEngineRepo(dir);
  const missing = path.join(cwd, 'untracked');
  fs.mkdirSync(missing);
  const options = { cwd, model: 'reject-open', prompt: '不会运行', worktree: true, thread_id: 'external' };
  for (const [name, args] of [
    ['codex_exec', { ...options, cwd: missing }], ['codex_exec', options], ['codex_fork', options],
    ['codex_exec', { ...options, model: 'normal', prompt: '拒绝轮次' }],
  ]) {
    const before = readRpc(dir, 'turn/start').length;
    const failed = await call(name, args);
    assert.equal(failed.isError, true);
    // 只有明确拒绝轮次的用例会收到一次启动请求，其余失败发生在线程打开之前。
    assert.equal(readRpc(dir, 'turn/start').length - before, args.prompt === '拒绝轮次' ? 1 : 0);
    if (args.cwd === missing) assert.match(failed.content[0].text, /子目录/);
    const trees = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd: root, encoding: 'utf8', windowsHide: true });
    assert.equal(trees.status, 0);
    assert.equal(trees.stdout.match(/^worktree /gm).length, 1);
    assert.ok(!fs.readdirSync(dir).some((name) => name.startsWith('codex-bridge-worktree-')));
  }
  const dirty = await call('codex_exec', { ...options, model: 'dirty-open' });
  assert.equal(fs.readFileSync(path.join(dirty.structuredContent.job.cwd, 'keep.txt'), 'utf8'), 'keep');
  assert.deepEqual(readRpc(dir, 'turn/start').map((rpc) => rpc.params.input[0].text), ['拒绝轮次']);
});

test('确认中断后采集未上报的 Git 差集与回滚指纹，未确认时禁止自动回滚', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  const { cwd, file } = createEngineRepo(dir);
  for (const prompt of ['等待写入', '等待拒绝写入']) {
    const running = await activeJob(call, prompt, { cwd, sandbox: 'workspace-write' });
    const job = (await call('codex_job_cancel', { job_id: running.id })).structuredContent.job;
    assert.equal(job.status, 'cancelled');
    if (prompt === '等待写入') {
      const rel = 'packages/example/tracked.txt';
      assert.deepEqual(job.changedFiles, [rel]);
      assert.ok(job.checkpoint.postFileMtimes[rel] > 0);
      assert.match(job.gitDiffStat, /tracked\.txt/);
      fs.writeFileSync(file, '手工修改');
      fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
      const blocked = await call('codex_job_rollback', { job_id: job.id });
      assert.deepEqual(blocked.structuredContent.conflicts, [rel]);
      assert.equal(fs.readFileSync(file, 'utf8'), '手工修改');
      const restored = await call('codex_job_rollback', { job_id: job.id, force: true });
      assert.equal(restored.structuredContent.rolledBack, true);
      assert.equal(fs.readFileSync(file, 'utf8'), 'before');
    } else {
      assert.match(job.rollbackBlocked, /禁止自动回滚/);
      const result = await call('codex_job_rollback', { job_id: job.id });
      assert.match(result.structuredContent.message, /无法确认/);
      assert.equal(fs.readFileSync(file, 'utf8'), 'interrupted');
    }
  }
});

test('硬超时和静默自动中断都等待 Git 差集与回滚指纹落盘', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-interrupt-'));
  const previous = process.env.CODEX_APP_SERVER_IDLE_MS;
  const env = createFixtureCli(dir);
  const store = new JobStore(dir);
  const { cwd, file } = createEngineRepo(dir);
  process.env.CODEX_APP_SERVER_IDLE_MS = '100';
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_APP_SERVER_IDLE_MS;
    else process.env.CODEX_APP_SERVER_IDLE_MS = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const autoCancelOnStall of [false, true]) {
    const job = await executeCodexTask({
      cwd, engine: 'app-server', sandbox: 'workspace-write', prompt: '等待写入',
      autoCancelOnStall, _stallCheckIntervalMs: 25, _idleTimeoutMs: autoCancelOnStall ? 300 : 0,
      _timeoutMs: autoCancelOnStall ? 5000 : 300,
      /** 使用临时 CLI 运行真实轮次并写入跟踪文件，不发送文件变动事件。 */
      _spawnFn: (args) => spawn(process.execPath, [path.join(dir, 'fixture.mjs'), ...args], {
        env: { ...process.env, ...env }, windowsHide: true,
      }),
    }, store);
    assert.equal(job.status, 'failed');
    assert.match(job.error, autoCancelOnStall ? /静默超过/ : /超时终止/);
    assert.deepEqual(job.changedFiles, ['packages/example/tracked.txt']);
    assert.equal(job.checkpoint.postFileMtimes[job.changedFiles[0]], Math.trunc(fs.statSync(file).mtimeMs));
    assert.equal((await rollbackCodexJob(job)).rolledBack, true);
    assert.equal(fs.readFileSync(file, 'utf8'), 'before');
  }
  assert.equal(readRpc(dir, 'turn/interrupt').length, 2);
  await eventually(() => readRpc(dir, 'stdin/end').length === readRpc(dir, 'initialize').length);
});

test('文件修改开始、失败和拒绝仅保留进度，不产生虚假改动和回滚目标', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  const { cwd } = createEngineRepo(dir);
  const result = await call('codex_exec', { cwd, prompt: '补丁失败', sandbox: 'workspace-write' });
  const { job } = result.structuredContent;
  assert.deepEqual(job.changedFiles, []);
  assert.equal(job.noChangesWarning, true);
  assert.ok(job.events.some((event) => event.title.includes('准备文件修改')));
  assert.deepEqual(job.checkpoint.postFileMtimes, {});
});

test('Windows 包装器提前退出后按仍存活的子进程编号回收整棵树', (t) => {
  const calls = [];
  const original = childProcess.spawnSync;
  // 拦截系统操作，绝不能对测试编号执行真实终止命令。
  childProcess.spawnSync = (command, args) => {
    calls.push([command, args]);
    return { status: 0, stdout: '801\r\n802\r\n' };
  };
  syncBuiltinESMExports();
  t.after(() => { childProcess.spawnSync = original; syncBuiltinESMExports(); });
  const target = { child: { pid: 800, exitCode: 0, signalCode: null } };
  AppServerClient.prototype.forceStop.call(target);
  if (process.platform === 'win32') {
    assert.match(calls[0][1].at(-1), /ParentProcessId=800/);
    assert.deepEqual(calls.slice(1), ['801', '802'].map((pid) => ['taskkill', ['/PID', pid, '/T', '/F']]));
  } else assert.deepEqual(calls, []);
});

test('双引擎配置和历史任务兼容，非法配置重置为 auto', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-migrate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = new ConfigStore(dir);
  assert.equal(cfg.getConfig().engine, 'auto');
  cfg.saveConfig({ engine: 'app-server' });
  assert.equal(new ConfigStore(dir).getConfig().engine, 'app-server');
  assert.equal(cfg.saveConfig({ engine: 'unknown' }).engine, 'auto');
  fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify([{ id: 'old', status: 'completed' }]));
  const previous = new JobStore(dir).getJob('old');
  assert.deepEqual([previous.engine, previous.engineFallback, previous.threadId || '', previous.turnId, previous.parentThreadId],
    ['exec', false, '', '', '']);
});

test('默认长连接支持原生契约、流式事件和续聊，审查与单次 exec 覆盖仍使用独立进程', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
  const first = await call('codex_exec', { prompt: '测试', model: 'test-model', reasoning_effort: 'high', output_schema: schema });
  const { job } = first.structuredContent;
  assert.equal(job?.status, 'completed', first.content[0].text);
  assert.deepEqual([job.engine, job.engineFallback, job.structuredResult], ['app-server', false, { ok: true }]);
  assert.ok(job.threadId && job.turnId);
  const [init, ready, start, turn] = readRpc(dir);
  assert.equal(init.method, 'initialize');
  assert.ok(init.params.clientInfo.name && init.params.capabilities.experimentalApi);
  assert.equal(ready.method, 'initialized');
  assert.equal(ready.id, undefined);
  assert.equal(start.params.sandbox, 'read-only');
  assert.equal(start.params.approvalPolicy, 'never');
  assert.deepEqual(turn.params, {
    threadId: job.threadId, input: [{ type: 'text', text: '测试' }], cwd: dir, approvalPolicy: 'never',
    model: 'test-model', effort: 'high', outputSchema: schema, sandboxPolicy: { type: 'readOnly' },
  });
  const resume = await call('codex_resume', { prompt: '流式', use_last: true });
  const next = resume.structuredContent.job;
  assert.deepEqual([next.threadId, next.engine, next.lastMessage], [job.threadId, 'app-server', '逐段回复']);
  assert.notEqual(next.turnId, job.turnId);
  assert.ok(next.events.some((e) => e.type === 'usage'));
  assert.equal(readRpc(dir, 'thread/resume')[0].params.approvalPolicy, 'never');
  assert.equal(readFixtureCalls(dir).length, 1);
  const failure = await call('codex_exec', { prompt: '拒绝轮次' });
  assert.equal(failure.structuredContent.job.status, 'failed');
  assert.match(failure.structuredContent.job.error, /本轮无法执行/);
  assert.equal(readFixtureCalls(dir).length, 1, '握手后不得重跑业务请求');
  const review = await call('codex_review', { prompt: 'review', mode: 'base', base_branch: 'main' });
  assert.equal(review.structuredContent.job.engine, 'exec');
  assert.equal(readFixtureCalls(dir).at(-1)[0], 'review');
  await call('app_save_config', { config: { engine: 'exec' } });
  assert.equal((await call('codex_exec', { prompt: '旧版' })).structuredContent.job.engine, 'exec');
  const override = await call('codex_resume', { prompt: '指定', engine: 'app-server', thread_id: job.threadId });
  assert.equal(override.structuredContent.job.engine, 'app-server');
  assert.equal((await call('codex_exec', { prompt: '非法', engine: 'bad' })).isError, true);
});

test('启动和握手失败仅在 auto 下回退，显式长连接返回诊断，精简失败可回退标准启动', async (t) => {
  for (const mode of ['exit', 'reject']) {
    const { dir, call } = createRuntimeFixture(t, { MOCK_INIT: mode });
    for (const name of ['codex_exec', 'codex_resume']) {
      const result = await call(name, { prompt: '兼容', thread_id: 'old-thread', slim_runtime: false });
      const { job } = result.structuredContent;
      assert.deepEqual([job.engine, job.engineFallback, job.status], ['exec', true, 'completed']);
      assert.ok(job.events.some((e) => e.type === 'warning' && /initialize/.test(e.detail)));
    }
    const count = readFixtureCalls(dir).filter(([kind]) => kind === 'exec').length;
    await call('app_save_config', { config: { engine: 'app-server', slimRuntime: false } });
    for (const engine of ['app-server', undefined]) {
      const rejected = await call('codex_exec', { prompt: '失败', engine });
      assert.equal(rejected.isError, true);
      assert.match(rejected.content[0].text, /app-server.*initialize/);
    }
    assert.equal(readFixtureCalls(dir).filter(([kind]) => kind === 'exec').length, count);
    const forced = await call('codex_exec', { engine: 'exec', prompt: '独立' });
    assert.equal(forced.structuredContent.job.engineFallback, false);
  }
  const { dir, call } = createRuntimeFixture(t, { MOCK_INIT: 'slim' });
  const { job } = (await call('codex_exec', { prompt: '兼容' })).structuredContent;
  assert.deepEqual([job.engine, job.slimRuntime, job.slimFallback], ['app-server', false, true]);
  assert.deepEqual(readFixtureCalls(dir).map((args) => args.includes('-c')), [true, false]);
});

test('并发首发共用握手和进程，纠偏按线程路由，空闲时优雅退出并在下次请求重建', async (t) => {
  const { dir, call, drain } = createRuntimeFixture(t, { CODEX_APP_SERVER_IDLE_MS: '120' });
  const [a, b] = await Promise.all([activeJob(call, '等待甲'), activeJob(call, '等待乙')]);
  assert.equal(readFixtureCalls(dir).length, 1);
  assert.deepEqual(readFixtureCalls(dir)[0].slice(0, 2), ['app-server', '--stdio']);
  assert.equal(readRpc(dir, 'initialize').length, 1);
  assert.notEqual(a.threadId, b.threadId);
  for (const job of [b, a]) {
    const res = await call('codex_job_steer', { job_id: job.id, prompt: '纠偏' });
    assert.deepEqual(res.structuredContent, { jobId: job.id, threadId: job.threadId, turnId: job.turnId });
    assert.deepEqual(readRpc(dir, 'turn/steer').at(-1).params, {
      threadId: job.threadId, expectedTurnId: job.turnId, input: [{ type: 'text', text: '纠偏' }],
    });
    await call('codex_job_steer', { job_id: job.id, prompt: '结束' });
    const status = await call('codex_job_status', { job_id: job.id, wait_sec: 3 });
    assert.equal(status.structuredContent.job.lastMessage, '收到-' + job.prompt);
    assert.ok(status.structuredContent.job.events.some((event) => event.type === 'steer'));
    if (job === b) {
      await new Promise((resolve) => setTimeout(resolve, 220));
      assert.equal(readRpc(dir, 'stdin/end').length, 0);
    }
  }
  await eventually(() => readRpc(dir, 'stdin/end').length);
  const after = await call('codex_exec', { prompt: '重建' });
  assert.equal(after.structuredContent.job.engine, 'app-server');
  assert.equal(readRpc(dir, 'initialize').length, 2);
  await drain();
  assert.equal(readRpc(dir, 'stdin/end').length, 2);
});

test('纠偏拒绝空输入、独立进程和终态，竞态失败保留原任务结果', async (t) => {
  const { call } = createRuntimeFixture(t, {});
  const old = await call('codex_exec', { prompt: 'slow', engine: 'exec', background: true });
  const invalid = await call('codex_job_steer', { job_id: old.structuredContent.job_id, prompt: '修改' });
  assert.match(invalid.content[0].text, /exec.*codex_resume/);
  const job = await activeJob(call, '等待纠偏');
  const empty = await call('codex_job_steer', { job_id: job.id, prompt: '  ' });
  assert.match(empty.content[0].text, /不能为空/);
  for (const prompt of ['竞态', '再次纠偏']) {
    const response = await call('codex_job_steer', { job_id: job.id, prompt });
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /codex_resume/);
  }
  const result = (await call('codex_job_status', { job_id: job.id })).structuredContent.job;
  assert.deepEqual([result.status, result.lastMessage, result.error], ['completed', '原始结果', '']);
});

test('意外审批请求即时拒绝并告警，额度热查询及推送不额外启动进程', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  const approval = await call('codex_exec', { prompt: '审批', sync_wait_sec: 3 });
  assert.equal(approval.structuredContent.job.lastMessage, '已拒绝');
  assert.ok(approval.structuredContent.job.events.some((e) => e.type === 'warning' && e.detail.includes('requestApproval')));
  assert.ok(readRpc(dir).some((msg) => msg.error && msg.id === 'approval-' + approval.structuredContent.job.threadId));
  const hot = await call('app_refresh_usage', {});
  assert.equal(hot.structuredContent.codexProfile.usage.primary.usedPercent, 45);
  await call('codex_exec', { prompt: '额度' });
  for (const name of ['app_get_dashboard_state', 'app_refresh_usage']) {
    const profile = (await call(name, {})).structuredContent.codexProfile;
    assert.equal(profile.usage.primary.usedPercent, 78);
  }
  assert.equal(readFixtureCalls(dir).length, 1);
  assert.equal(readRpc(dir, 'account/rateLimits/read').length, 1);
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
    assert.equal(legacy.groupId, '');
    assert.equal(legacy.phase, '');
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
        engine: 'exec',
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
        engine: 'exec',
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

test('paneScopeMeta 统计其他对话的活跃轮次，认领不得泄露归属或重复返回任务详情', async (t) => {
  const { call } = createRuntimeFixture(t, {});
  // 在同一服务中保持轮次活跃，避免重启迁移把运行中的任务改为失败。
  const other = await activeJob(call, '等待其他对话', {
    conversation_id: 'conv-other-1', conversation_title: '其他主对话',
  });
  const unbound = (await call('codex_exec', {
    prompt: '漏传对话的任务', group_id: 'grp-ui', phase: 'frontend',
  })).structuredContent.job;
  assert.equal(unbound.status, 'completed');
  const scope = { conversation_id: 'pane_tmp_new', include_skills: false, include_profile: false };
  const { jobs, paneScopeMeta } = (await call('app_get_dashboard_state', scope)).structuredContent;
  assert.deepEqual(jobs, []);
  assert.equal(paneScopeMeta.otherRunningCount, 1);
  assert.equal(paneScopeMeta.unboundTotalCount, 1);
  assert.equal(paneScopeMeta.unboundFinishedCount, 1);
  assert.deepEqual(paneScopeMeta.unboundJobs.map((job) => [job.id, job.phase]), [[unbound.id, 'frontend']]);
  assert.deepEqual(paneScopeMeta.conversations.map((c) => [c.conversationId, c.runningCount]), [['conv-other-1', 1]]);

  const claim = { job_id: unbound.id, conversation_id: scope.conversation_id, conversation_title: '当前侧边栏会话' };
  const rejected = await call('app_bind_job_conversation', { ...claim, job_id: other.id });
  assert.equal(rejected.isError, true);
  assert.deepEqual(rejected.structuredContent, { error: 'CONVERSATION_ALREADY_BOUND' });
  assert.doesNotMatch(JSON.stringify(rejected), /conv-other-1|其他主对话|ownerConversationId/);

  const first = await call('app_bind_job_conversation', claim);
  assert.equal(first.isError, undefined);
  assert.equal(first.structuredContent.bound, true);
  assert.equal(first.structuredContent.job.conversationId, scope.conversation_id);
  const again = await call('app_bind_job_conversation', { ...claim, conversation_title: '不得覆盖' });
  assert.equal(again.isError, undefined);
  assert.deepEqual(again.structuredContent, { bound: true, jobId: unbound.id });
  assert.doesNotMatch(JSON.stringify(again), /漏传对话的任务/);
  const after = (await call('app_get_dashboard_state', scope)).structuredContent;
  assert.deepEqual(after.jobs.map((job) => [job.id, job.conversationTitle]), [[unbound.id, claim.conversation_title]]);
  assert.deepEqual(after.paneScopeMeta.unboundJobs, []);
  assert.equal(after.paneScopeMeta.otherRunningCount, 1);
  await call('codex_job_cancel', { job_id: other.id });
  assert.equal((await call('app_get_dashboard_state', scope)).structuredContent.paneScopeMeta.otherRunningCount, 0);
});

test('open_codex_console 忽略其他对话的任务编号，只从当前对话推断项目、技能、标题和选中项', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  // 给两个项目放入不同技能，验证目录选择和实际技能扫描都遵守对话边界。
  for (const name of ['local', 'foreign']) {
    const skill = path.join(dir, name, '.agents', 'skills', 'scope-' + name);
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: scope-' + name + '\ndescription: 隔离验证\n---\n');
  }
  const own = (await call('codex_exec', {
    cwd: path.join(dir, 'local'), prompt: '本地', conversation_id: 'local', conversation_title: '当前标题',
  })).structuredContent.job;
  const other = await activeJob(call, '等待其他项目', {
    cwd: path.join(dir, 'foreign'), conversation_id: 'foreign', conversation_title: '其他标题',
  });
  for (const jobId of [other.id, 'missing']) {
    const opened = await call('open_codex_console', { jobId, conversation_id: 'local' });
    const state = opened.structuredContent;
    assert.deepEqual(state.jobs.map((job) => job.id), [own.id]);
    assert.equal(state.selectedJobId, own.id);
    assert.equal(state.explicitJobSelection, false);
    assert.equal(state.activeConversationTitle, '当前标题');
    assert.equal(state.activeProjectCwd, own.cwd);
    assert.equal(state.focusTab, 'dispatch');
    // 首包轻载不再同步扫描技能目录，改为前端携带 activeProjectCwd 异步补拉
    assert.equal(state.skillsLoaded, false);
    assert.equal(state.availableSkills, undefined);
    const localSkills = (
      await call('app_get_dashboard_state', {
        conversation_id: 'local',
        cwd: state.activeProjectCwd,
        include_jobs: false,
        include_skills: true,
        include_profile: false,
      })
    ).structuredContent.availableSkills;
    assert.ok(localSkills.some((skill) => skill.name === 'scope-local'));
    assert.ok(!localSkills.some((skill) => skill.name === 'scope-foreign'));
    assert.match(opened.content[0].text, /运行中任务 0 个/);
  }
  const empty = (await call('open_codex_console', { jobId: other.id, conversation_id: 'empty' })).structuredContent;
  assert.deepEqual([empty.selectedJobId, empty.activeProjectCwd, empty.activeConversationTitle], ['', '', '']);
  assert.equal(empty.explicitJobSelection, false);
  assert.equal(empty.skillsLoaded, false);
  const emptySkills = (
    await call('app_get_dashboard_state', {
      conversation_id: 'empty',
      include_jobs: false,
      include_skills: true,
      include_profile: false,
    })
  ).structuredContent.availableSkills;
  assert.ok(!emptySkills.some((skill) => skill.name === 'scope-foreign'));
  const allowed = (await call('open_codex_console', { jobId: ' ' + other.id + ' ', conversation_id: 'foreign' })).structuredContent;
  assert.deepEqual([allowed.explicitJobSelection, allowed.selectedJobId, allowed.activeProjectCwd], [true, other.id, other.cwd]);
  assert.equal(allowed.skillsLoaded, false);
  const foreignSkills = (
    await call('app_get_dashboard_state', {
      conversation_id: 'foreign',
      cwd: allowed.activeProjectCwd,
      include_jobs: false,
      include_skills: true,
      include_profile: false,
    })
  ).structuredContent.availableSkills;
  assert.ok(foreignSkills.some((skill) => skill.name === 'scope-foreign'));
  await call('codex_job_cancel', { job_id: other.id });
});

test('codex_fork 继承去空白后的父任务上下文与只读沙箱，任务详情和摘要保留准确来源', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  const parent = (await call('codex_exec', {
    prompt: '父任务执行', conversation_id: 'conv-fork-parent', conversation_title: '分叉测试对话',
    group_id: 'grp-fork-1', project_name: '分叉项目', sandbox: 'read-only',
  })).structuredContent.job;
  assert.equal(parent.status, 'completed');
  for (const [selector, expectedId] of [
    [{ job_id: '  ' + parent.id + '  ', preset_id: 'daily-coding' }, parent.id],
    [{ thread_id: '  ' + parent.threadId + '  ' }, ''],
  ]) {
    const result = await call('codex_fork', { ...selector, prompt: '分叉尝试替代方案', inject_rules: false });
    const fork = result.structuredContent.job;
    assert.equal(fork?.status, 'completed', result.content[0].text);
    assert.equal(fork.kind, 'fork');
    assert.equal(fork.parentThreadId, parent.threadId);
    assert.equal(fork.parentJobId, expectedId);
    for (const key of ['cwd', 'conversationId', 'conversationTitle', 'groupId', 'projectName', 'sandbox']) {
      assert.equal(fork[key], parent[key], key);
    }
    // 同时检查线程和轮次的实际权限，避免只有展示字段继承了只读值。
    assert.equal(readRpc(dir, 'thread/fork').at(-1).params.sandbox, 'read-only');
    assert.equal(readRpc(dir, 'turn/start').at(-1).params.sandboxPolicy.type, 'readOnly');
    assert.equal(new JobStore(dir).getJob(fork.id).parentJobId, expectedId);
    const dashboard = await call('app_get_dashboard_state', {
      conversation_id: parent.conversationId, summary_only: true, selected_job_id: parent.id,
      include_skills: false, include_profile: false,
    });
    const summary = dashboard.structuredContent.jobs.find((job) => job.id === fork.id);
    assert.equal(summary.isSummary, true);
    assert.equal(summary.parentJobId, expectedId);
    assert.equal(summary.canSteer, false);
  }
  // 外部线程没有本地父任务，按预设再按全局默认值回退。
  for (const [preset_id, expected] of [['readonly-research', 'read-only'], [undefined, 'workspace-write']]) {
    const result = await call('codex_fork', { thread_id: ' external ', cwd: dir, prompt: '外部线程', preset_id });
    assert.equal(result.structuredContent.job?.sandbox, expected, result.content[0].text);
  }
});

test('canSteer 只在长连接任务拥有活跃线程和轮次时为真，详情与摘要随轮次结束更新', async (t) => {
  const { call } = createRuntimeFixture(t, {});
  const selected = (await call('codex_exec', { prompt: '选中项' })).structuredContent.job;
  const active = await activeJob(call, '等待纠偏');
  assert.equal(active.canSteer, true);
  const options = { summary_only: true, selected_job_id: selected.id, include_skills: false, include_profile: false };
  const dashboard = (await call('app_get_dashboard_state', options)).structuredContent;
  const summary = dashboard.jobs.find((job) => job.id === active.id);
  assert.equal(summary.isSummary, true);
  assert.equal(summary.canSteer, true);
  assert.equal(dashboard.jobs.find((job) => job.id === selected.id).canSteer, false);
  const stopped = await call('codex_job_cancel', { job_id: active.id });
  assert.equal(stopped.structuredContent.job.canSteer, false);
  const after = (await call('app_get_dashboard_state', options)).structuredContent;
  assert.equal(after.jobs.find((job) => job.id === active.id).canSteer, false);
});

test('JobStore 判定 canSteer 时逐项检查引擎、线程、轮次和实时控制句柄', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-can-steer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JobStore(dir);
  const ready = { engine: 'app-server', threadId: 'thread', turnId: 'turn' };
  for (const missing of [{ engine: 'exec' }, { threadId: '' }, { turnId: '' }]) {
    const job = store.createJob({ ...ready, ...missing });
    store.attachTurn(job.id, { active: () => true });
    assert.equal(store.getJob(job.id).canSteer, false);
  }
  const job = store.createJob(ready);
  assert.equal(store.getJob(job.id).canSteer, false);
  let active = true;
  store.attachTurn(job.id, { active: () => active });
  assert.equal(store.getJob(job.id).canSteer, true);
  // 结束通知可能先于任务终态，能力需要实时反映控制句柄的变化。
  active = false;
  assert.equal(store.getJob(job.id).canSteer, false);
  store.finishJob(job.id, 'completed');
  store.attachTurn(job.id, { active: () => true });
  assert.equal(store.getJob(job.id).canSteer, false);
});

test('UI 签名覆盖未归属列表截断后的计数、配置和任务能力变化', () => {
  const meta = {
    unboundJobs: Array.from({ length: 12 }, (_, i) => ({ id: String(i), status: 'completed' })),
    unboundTotalCount: 15, unboundFinishedCount: 13, otherRunningCount: 0, conversations: [],
  };
  const job = { id: 'job', status: 'running', engine: 'app-server' };
  /** 只改变指定的任务、配置或侧栏字段，验证每个字段都能独立使签名失效。 */
  const signature = (patch = {}, config = {}, scope = {}) =>
    computeDashboardSignature([{ ...job, ...patch }], { ephemeral: false, ...config }, null, '', { ...meta, ...scope });
  const initial = signature();
  assert.equal(signature({}, {}, structuredClone(meta)), initial);
  assert.notEqual(signature({}, {}, { unboundTotalCount: 14 }), initial);
  assert.notEqual(signature({}, {}, { unboundFinishedCount: 12 }), initial);
  assert.notEqual(signature({}, { ephemeral: true }), initial);
  for (const patch of [
    { canSteer: false }, { parentJobId: 'parent' }, { threadId: 'thread' }, { turnId: 'turn' },
    { ephemeral: true }, { projectName: '另一个项目' },
  ]) {
    assert.notEqual(signature(patch), initial, JSON.stringify(patch));
  }
  assert.notEqual(signature({ canSteer: false }), signature({ canSteer: true }));
});

test('UI 返工必须持有终态持久线程，纠偏以服务端能力为准并兼容旧快照', () => {
  const job = { status: 'completed', threadId: ' thread ', engine: 'app-server', turnId: 'turn' };
  assert.equal(followupThreadId(job), 'thread');
  for (const patch of [
    { ephemeral: true }, { status: 'running' }, { threadId: '  ' }, { threadId: null },
    { threadId: {} }, { threadId: '--last' }, { threadId: 'bad id' },
  ]) {
    assert.equal(followupThreadId({ ...job, ...patch }), '');
  }
  const running = { ...job, status: 'running' };
  assert.equal(canSteerJob(running), true);
  assert.equal(canSteerJob({ ...running, canSteer: true }), true);
  assert.equal(canSteerJob({ ...running, canSteer: false }), false);
  assert.equal(canSteerJob({ ...running, canSteer: 'false' }), false);
  assert.equal(canSteerJob({ ...running, engine: 'exec' }), false);
  assert.equal(canSteerJob({ ...running, threadId: '' }), false);
  assert.equal(canSteerJob({ ...running, turnId: '' }), false);
  assert.equal(canSteerJob(job), false);
});

test('UI 分叉在同线程多次返工后精确定位父任务，明确的父编号不可见时不猜测', () => {
  const jobs = ['resume-2', 'resume-1', 'exec'].map((id) => ({ id, threadId: 'same' }));
  assert.equal(findParentJob(jobs, { parentJobId: 'resume-1', parentThreadId: 'same' }), jobs[1]);
  assert.equal(findParentJob(jobs, { parentJobId: 'exec' }), jobs[2]);
  assert.equal(findParentJob(jobs, { parentJobId: 'hidden', parentThreadId: 'same' }), undefined);
  assert.equal(findParentJob(jobs, { parentThreadId: 'same' }), jobs[0]);
  assert.equal(findParentJob([{ threadId: '' }], {}), undefined);
});

test('UI 发单表单按会话隔离，纠偏和返工草稿按会话与任务隔离', () => {
  const drafts = createDraftStore(() => ({ prompt: '', skills: [] }));
  const form = drafts.dispatch('A');
  form.prompt = '发单 A';
  form.skills.push('skill');
  assert.deepEqual(drafts.dispatch('B'), { prompt: '', skills: [] });
  assert.equal(drafts.dispatch('A'), form);
  const original = drafts.job('A', '1');
  original.steerInput = '纠偏 A1';
  original.resumeInput = '返工 A1';
  assert.deepEqual(drafts.job('A', '2'), { steerInput: '', resumeInput: '' });
  assert.deepEqual(drafts.job('B', '1'), { steerInput: '', resumeInput: '' });
  // 模拟自动追踪切走后收到原任务提交成功的响应。
  drafts.job('A', '2').resumeInput = '返工 A2';
  drafts.job('B', '1').resumeInput = '返工 B1';
  original.resumeInput = '';
  assert.equal(drafts.job('A', '1').steerInput, '纠偏 A1');
  assert.equal(drafts.job('A', '1').resumeInput, '');
  assert.equal(drafts.job('A', '2').resumeInput, '返工 A2');
  assert.equal(drafts.job('B', '1').resumeInput, '返工 B1');
  assert.notEqual(drafts.job('a:b', 'c'), drafts.job('a', 'b:c'));
  // 首次生成临时 pane_xxx 会话时，空会话下提前输入的发单草稿应无损迁移且不覆盖已有会话
  const prePaneForm = drafts.dispatch('');
  prePaneForm.prompt = '首屏提前输入的指令';
  drafts.migrateDispatch('', 'pane_temp_1');
  assert.equal(drafts.dispatch('pane_temp_1'), prePaneForm);
  assert.equal(drafts.dispatch('pane_temp_1').prompt, '首屏提前输入的指令');
  assert.deepEqual(drafts.dispatch(''), { prompt: '', skills: [] });
  drafts.dispatch('').prompt = '不应覆盖已有会话';
  drafts.migrateDispatch('', 'pane_temp_1');
  assert.equal(drafts.dispatch('pane_temp_1').prompt, '首屏提前输入的指令');
});

test('UI 异常契约仅展示转义后的原始 JSON，不能误报通过、落盘或生成文件按钮', () => {
  const badString = { toString: '<img src=x onerror=bad>' };
  const change = { applied: false, summary: '说明', modifiedAreas: [], verificationCommands: [], risks: [] };
  const brief = { conclusion: '调研', evidenceFiles: [], openQuestions: [] };
  const review = { overallVerdict: 'pass', summary: '审查' };
  for (const [schemaPreset, structuredResult] of [
    ['review-findings', review],
    ['', review],
    ['review-findings', { ...review, findings: [null] }],
    ['review-findings', { ...review, findings: [{ severity: 'low', file: 'a', line: '1', issue: '', suggestion: '' }] }],
    ['code-change', { ...change, applied: 'false' }],
    ['code-change', { ...change, modifiedAreas: [badString] }],
    ['code-change', { ...change, summary: badString }],
    ['research-brief', { ...brief, evidenceFiles: [null] }],
    ['research-brief', { ...brief, openQuestions: [badString] }],
    ['research-brief', { ...brief, extra: '未知字段' }],
  ]) {
    const html = renderStructuredResultSection({ id: 'x', schemaPreset, structuredResult });
    assert.match(html, /契约格式异常/);
    assert.match(html, /box-structured-result/);
    assert.doesNotMatch(html, /未发现阻塞性问题|已落盘修改|data-open-file|<img|structured-card/);
    if (JSON.stringify(structuredResult).includes('toString')) assert.match(html, /&lt;img/);
  }
});

test('UI 合法契约按类型渲染卡片并转义文本、文件属性与任务编号', () => {
  const attack = '"><img src=x>';
  /** 用带引号的任务编号渲染契约内容，检查卡片与原始模式的转义。 */
  const renderCard = (structuredResult, raw = false) =>
    renderStructuredResultSection({ id: attack, cwd: '/repo', structuredResult }, raw);
  const review = { overallVerdict: 'pass', summary: attack, findings: [] };
  assert.match(renderCard(review), /未发现阻塞性问题/);
  const change = { applied: false, summary: attack, modifiedAreas: [], verificationCommands: [attack], risks: [] };
  assert.match(renderCard(change), /尚未落盘/);
  assert.match(renderCard({ ...change, applied: true }), /已落盘修改/);
  const brief = { conclusion: attack, evidenceFiles: [attack], openQuestions: [] };
  assert.match(renderCard(brief), /data-open-file="&quot;&gt;&lt;img/);
  for (const data of [review, change, brief]) {
    assert.match(renderCard(data), /structured-card/);
    assert.match(renderCard(data, true), /box-structured-result/);
    assert.doesNotMatch(renderCard(data) + renderCard(data, true), /<img|契约格式异常/);
  }
});

test('UI 构建产物包含新监工结构', () => {
  const uiHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'dist', 'index.html'), 'utf8');
  for (const token of [
    'app_bind_job_conversation',
    'pane-focus-trigger',
    'exec-summary-strip',
    'structured-card',
    'btn-steer-job',
    'btn-fork-job',
    'btn-clear-unbound',
    'data-delete-unbound-job',
  ]) {
    assert.ok(uiHtml.includes(token), `构建产物缺少关键 UI 标记: ${token}`);
  }
});

test('app_delete_job 拒绝非法筛选条件，空编号集合不修改内存或磁盘', async (t) => {
  const { dir, call } = createRuntimeFixture(t, {});
  const loose = (await call('codex_exec', { prompt: '未归属' })).structuredContent.job;
  const bound = (await call('codex_exec', { prompt: '已有归属', conversation_id: 'safe' })).structuredContent.job;
  const file = path.join(dir, 'jobs.json');
  const before = fs.readFileSync(file, 'utf8');
  for (const job_id of ['ALL_FINISHED', loose.id]) {
    for (const filter of [
      { unbound_only: 'false' }, { unbound_only: 1 }, { unbound_only: null },
      { job_ids: null }, { job_ids: loose.id }, { job_ids: [loose.id, 123] },
      { job_ids: [null], unbound_only: true }, { unbound_only: true, conversation_id: ' safe ' },
    ]) {
      const rejected = await call('app_delete_job', { job_id, ...filter });
      assert.equal(rejected.isError, true);
      assert.deepEqual(rejected.structuredContent, { error: 'INVALID_ARGUMENT', deletedCount: 0 });
    }
    // 只有省略列表才能解除编号限制，去掉空白后的空集合也不得扩大范围。
    for (const filter of [{}, { unbound_only: true }, { conversation_id: 'safe' }]) {
      for (const job_ids of [[], ['  ']]) {
        const result = await call('app_delete_job', { job_id, job_ids, ...filter });
        assert.equal(result.isError, undefined);
        assert.deepEqual(result.structuredContent, { deletedCount: 0 });
      }
    }
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const state = await call('app_get_dashboard_state', { include_skills: false, include_profile: false });
  assert.deepEqual(new Set(state.structuredContent.jobs.map((job) => job.id)), new Set([loose.id, bound.id]));
});

test('app_delete_job 的 unbound_only 只删除指定的未归属历史，保留运行中任务并隐藏列表', async (t) => {
  const { call } = createRuntimeFixture(t, {});
  const bound = (await call('codex_exec', { prompt: '已归属', conversation_id: 'conv-safe' })).structuredContent.job;
  const first = (await call('codex_exec', { prompt: '单删' })).structuredContent.job;
  const second = (await call('codex_exec', { prompt: '指定批删' })).structuredContent.job;
  const last = (await call('codex_exec', { prompt: '拒绝轮次' })).structuredContent.job;
  assert.equal(last.status, 'failed');
  const running = await activeJob(call, '等待清理完成');
  // 每次都检查精确条数与响应字段，防止拒绝删除时仍回传其他对话的列表。
  for (const [job_id, job_ids, deletedCount] of [
    [bound.id, undefined, 0], [running.id, undefined, 0], [first.id, [second.id], 0],
    [first.id, undefined, 1], ['ALL_FINISHED', [' ' + second.id + ' ', bound.id, running.id], 1],
    ['ALL_FINISHED', undefined, 1], ['ALL_FINISHED', undefined, 0],
  ]) {
    const result = await call('app_delete_job', { job_id, job_ids, unbound_only: true });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, { deletedCount });
  }
  const state = (await call('app_get_dashboard_state', { include_skills: false, include_profile: false })).structuredContent;
  assert.deepEqual(state.jobs.map((job) => [job.id, job.status]), [[running.id, 'running'], [bound.id, 'completed']]);
  await call('codex_job_cancel', { job_id: running.id });
});

test('JobStore 单删和批删共用对话、编号、目录和项目过滤，未归属模式取所有限制的交集', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-delete-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new JobStore(dir);
  for (const bulk of [false, true]) {
    const job = store.createJob({ cwd: dir, projectName: 'Example' });
    store.finishJob(job.id, 'completed');
    const target = bulk ? 'ALL_FINISHED' : job.id;
    const allowed = { unboundOnly: true, jobIds: [job.id], cwd: dir, cwds: [dir], projectName: 'example' };
    for (const filter of [
      { ...allowed, jobIds: [] }, { ...allowed, jobIds: ['missing'] },
      { ...allowed, cwd: 'other' }, { ...allowed, cwds: ['other'] }, { ...allowed, projectName: 'other' },
      { conversationId: 'other' }, { jobIds: ['missing'] }, 'other',
    ]) {
      assert.equal(store.deleteJob(target, filter).deletedCount, 0);
      assert.ok(store.getJob(job.id));
    }
    assert.equal(store.deleteJob(target, allowed).deletedCount, 1);
    const bound = store.createJob({ conversationId: 'safe' });
    store.finishJob(bound.id, 'completed');
    const boundTarget = bulk ? 'ALL_FINISHED' : bound.id;
    assert.equal(store.deleteJob(boundTarget, { conversationId: 'other', jobIds: [bound.id] }).deletedCount, 0);
    assert.equal(store.deleteJob(boundTarget, { jobIds: [bound.id] }).deletedCount, 0);
    assert.equal(store.deleteJob(boundTarget, { conversationId: 'safe' }).deletedCount, 1);
  }
});

test('首屏轻载拆分：open_codex_console 与 app_get_dashboard_state 支持极速核心态、按需补拉及单文件瘦身骨架', async (t) => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-bridge-fastboot-'));
  const tmpCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-fastboot-'));
  const tmpProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-proj-fastboot-'));
  t.after(() => {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
    fs.rmSync(tmpProjectDir, { recursive: true, force: true });
  });

  // 构造模拟 ~/.codex 配置与本地会话用量日志，用于验证 fast 模式跳过 .jsonl 扫盘、full 模式正常读取
  fs.writeFileSync(path.join(tmpCodexHome, 'config.toml'), 'model = "gpt-5.3-codex"\nmodel_reasoning_effort = "high"\n', 'utf8');
  const sessionsDir = path.join(tmpCodexHome, 'sessions', '2026', '12', '24');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionsDir, 'rollout-fastboot.jsonl'),
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      payload: {
        rate_limits: {
          limit_id: 'codex',
          plan_type: 'pro',
          primary: { used_percent: 25, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) + 3600 },
          secondary: { used_percent: 40, window_minutes: 10080, resets_at: Math.floor(Date.now() / 1000) + 86400 },
        },
      },
    })}\n`,
    'utf8',
  );

  // 构造项目级技能与带有超大正文的任务记录
  const skillDir = path.join(tmpProjectDir, '.agents', 'skills', 'fastboot-demo-skill');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: fastboot-demo-skill\ndescription: 首屏异步补拉验证\n---\n', 'utf8');

  const preStore = new JobStore(tmpDataDir);
  const bigJob = preStore.createJob({
    prompt: 'A'.repeat(600),
    cwd: tmpProjectDir,
    conversationId: 'conv-fast',
    conversationTitle: '首屏验证对话',
  });
  preStore.finishJob(bigJob.id, 'completed', {
    lastMessage: '超长详细汇报'.repeat(500),
    gitDiffStat: '10 files changed',
  });

  // 启动 MCP Server（使用独立 CODEX_HOME 避免受宿主机热缓存干扰）
  const child = spawn(process.execPath, [SERVER_ENTRY, `--default-data-dir=${tmpDataDir}`], {
    cwd: PLUGIN_ROOT,
    env: { ...process.env, CODEX_HOME: tmpCodexHome, CODEX_BRIDGE_DATA_DIR: '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffer = '';
  let nextId = 1;
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        const resolver = pending.get(msg.id);
        pending.delete(msg.id);
        resolver(msg);
      }
    }
  });
  const req = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`请求超时: ${method}`));
      }, 10000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  t.after(() => child.kill());

  await req('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fastboot-test', version: '1.0.0' } });

  // 1. open_codex_console 默认发单视角首包：跳过技能扫盘与 .jsonl 用量扫盘，任务全走摘要态
  const openRes = await req('tools/call', {
    name: 'open_codex_console',
    arguments: { conversation_id: 'conv-fast' },
  });
  const openSc = openRes.result.structuredContent;
  assert.equal(openSc.skillsLoaded, false);
  assert.equal(openSc.availableSkills, undefined);
  assert.equal(openSc.codexProfile.usagePending, true);
  assert.equal(openSc.codexProfile.usage, null);
  assert.equal(openSc.codexProfile.defaultModel, 'gpt-5.3-codex');
  assert.equal(openSc.jobs.length, 1);
  assert.equal(openSc.jobs[0].isSummary, true);
  assert.equal(openSc.jobs[0].lastMessage, '');
  assert.equal(openSc.storageInfo.activeDataDir, path.resolve(tmpDataDir));

  // 2. 首屏核心态 app_get_dashboard_state（fast + include_selected_detail: false + include_skills: false）
  const coreRes = await req('tools/call', {
    name: 'app_get_dashboard_state',
    arguments: {
      conversation_id: 'conv-fast',
      summary_only: true,
      include_selected_detail: false,
      include_skills: false,
      include_profile: true,
      profile_mode: 'fast',
    },
  });
  const coreSc = coreRes.result.structuredContent;
  assert.equal(coreSc.availableSkills, undefined);
  assert.equal(coreSc.codexProfile.usagePending, true);
  assert.equal(coreSc.jobs[0].isSummary, true);
  assert.equal(coreSc.jobs[0].lastMessage, '');

  // 3. 异步补拉技能（include_jobs: false, include_profile: false, cwd）
  const skillsRes = await req('tools/call', {
    name: 'app_get_dashboard_state',
    arguments: {
      conversation_id: 'conv-fast',
      cwd: tmpProjectDir,
      include_jobs: false,
      include_skills: true,
      include_profile: false,
    },
  });
  const skillsSc = skillsRes.result.structuredContent;
  assert.equal(skillsSc.jobs, undefined);
  assert.equal(skillsSc.codexProfile, undefined);
  assert.ok(skillsSc.availableSkills.some((s) => s.name === 'fastboot-demo-skill'));

  // 4. 异步补拉完整档案（profile_mode: 'full', include_jobs: false）
  const profileRes = await req('tools/call', {
    name: 'app_get_dashboard_state',
    arguments: {
      include_jobs: false,
      include_skills: false,
      include_profile: true,
      profile_mode: 'full',
    },
  });
  const profileSc = profileRes.result.structuredContent;
  assert.equal(profileSc.jobs, undefined);
  assert.equal(profileSc.codexProfile.usagePending, false);
  assert.equal(profileSc.codexProfile.usage.primary.usedPercent, 25);

  // 5. 验证构建产物包含首帧骨架、主题防闪、存储目录 UI 且显著瘦身
  const htmlRes = await req('resources/read', { uri: 'ui://codex-bridge/app.html' });
  const html = htmlRes.result.contents[0].text;
  assert.ok(html.includes('boot-shell'));
  assert.ok(html.includes('prefers-color-scheme: dark'));
  assert.ok(html.includes('cfg-storage-dir'));
  assert.ok(Buffer.byteLength(html, 'utf8') < 420 * 1024, `单文件 HTML 应小于 420KB，实际为 ${Buffer.byteLength(html, 'utf8')} B`);
});

test('自定义插件数据存储目录：优先级锁定、安全迁移、冲突防护、运行中拦截、恢复默认与失效指针回退', async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-storage-base-'));
  const customDirA = path.join(os.tmpdir(), `codex-storage-a-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const customDirB = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-storage-b-'));
  const lockedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-storage-locked-'));
  const filePathNotDir = path.join(baseDir, 'not-a-directory.txt');
  fs.writeFileSync(filePathNotDir, 'plain file', 'utf8');

  t.after(() => {
    for (const d of [baseDir, customDirA, customDirB, lockedDir]) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  // 准备初始数据：在默认 baseDir 写入一份自定义配置与历史任务
  const initCfg = new ConfigStore(baseDir);
  initCfg.saveConfig({ defaultModel: 'gpt-storage-base', defaultTimeoutSec: 420 });
  const initJobs = new JobStore(baseDir);
  const jBase = initJobs.createJob({ prompt: 'base 任务', cwd: baseDir, conversationId: 'conv-storage' });
  initJobs.finishJob(jBase.id, 'completed');
  fs.writeFileSync(path.join(baseDir, 'hook-state.json'), JSON.stringify({ sample: { at: 1 } }), 'utf8');

  // 辅助函数：按指定启动参数和环境变量拉起独立 MCP Server
  function startServerClient(cliArgs, extraEnv = {}) {
    const child = spawn(process.execPath, [SERVER_ENTRY, ...cliArgs], {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, CODEX_BRIDGE_DATA_DIR: '', PLUGIN_DATA: '', ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    let idSeq = 1;
    const waiters = new Map();
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id && waiters.has(msg.id)) {
          const fn = waiters.get(msg.id);
          waiters.delete(msg.id);
          fn(msg);
        }
      }
    });
    return {
      async req(method, params = {}) {
        const id = idSeq++;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            waiters.delete(id);
            reject(new Error(`timeout: ${method}`));
          }, 10000);
          waiters.set(id, (msg) => {
            clearTimeout(timer);
            resolve(msg);
          });
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
      },
      close() {
        child.kill();
      },
    };
  }

  // 1. 显式 --data-dir 与 CODEX_BRIDGE_DATA_DIR 均应强制锁定并拒绝 app_set_data_dir
  for (const [cliArgs, extraEnv, expectedLockSource] of [
    [[`--data-dir=${lockedDir}`], {}, 'cli'],
    [[`--default-data-dir=${baseDir}`], { CODEX_BRIDGE_DATA_DIR: lockedDir }, 'env'],
  ]) {
    const lockedClient = startServerClient(cliArgs, extraEnv);
    try {
      await lockedClient.req('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'lock-test', version: '1.0.0' } });
      const dash = await lockedClient.req('tools/call', { name: 'app_get_dashboard_state', arguments: { include_skills: false, include_profile: false } });
      assert.equal(dash.result.structuredContent.storageInfo.locked, true);
      assert.equal(dash.result.structuredContent.storageInfo.lockSource, expectedLockSource);
      assert.equal(dash.result.structuredContent.storageInfo.activeDataDir, path.resolve(lockedDir));

      const denied = await lockedClient.req('tools/call', {
        name: 'app_set_data_dir',
        arguments: { target_dir: customDirA, mode: 'migrate' },
      });
      assert.equal(denied.result.isError, true);
      assert.equal(denied.result.structuredContent.error, 'STORAGE_LOCKED');
    } finally {
      lockedClient.close();
    }
  }

  // 2. 正常 --default-data-dir 启动：校验非法路径、自动建目录、复制迁移并保留旧目录备份
  const client1 = startServerClient([`--default-data-dir=${baseDir}`]);
  try {
    await client1.req('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'storage-test', version: '1.0.0' } });

    const invalidRel = await client1.req('tools/call', {
      name: 'app_set_data_dir',
      arguments: { target_dir: 'relative/path', mode: 'migrate' },
    });
    assert.equal(invalidRel.result.isError, true);
    assert.equal(invalidRel.result.structuredContent.error, 'INVALID_PATH');

    // Windows 下缺少盘符的根相对路径也应被拒绝，防止随工作盘符漂移
    if (process.platform === 'win32') {
      const invalidRootRel = await client1.req('tools/call', {
        name: 'app_set_data_dir',
        arguments: { target_dir: '\\codex-drive-missing', mode: 'migrate' },
      });
      assert.equal(invalidRootRel.result.isError, true);
      assert.equal(invalidRootRel.result.structuredContent.error, 'INVALID_PATH');
    }

    const invalidFile = await client1.req('tools/call', {
      name: 'app_set_data_dir',
      arguments: { target_dir: filePathNotDir, mode: 'migrate' },
    });
    assert.equal(invalidFile.result.isError, true);
    assert.equal(invalidFile.result.structuredContent.error, 'DIR_UNUSABLE');

    // 通过目录联接/符号链接指向当前生效目录时，应识别为同一物理目录且不触发冲突误报
    const symlinkToBase = path.join(os.tmpdir(), `codex-storage-link-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    t.after(() => fs.rmSync(symlinkToBase, { recursive: true, force: true }));
    fs.symlinkSync(baseDir, symlinkToBase, process.platform === 'win32' ? 'junction' : 'dir');
    const sameViaLink = await client1.req('tools/call', {
      name: 'app_set_data_dir',
      arguments: { target_dir: symlinkToBase, mode: 'migrate' },
    });
    assert.equal(sameViaLink.result.isError, undefined);
    assert.equal(sameViaLink.result.structuredContent.changed, false);

    // 自动创建 customDirA 并迁移 config.json / jobs.json / hook-state.json
    const migrated = await client1.req('tools/call', {
      name: 'app_set_data_dir',
      arguments: { target_dir: customDirA, mode: 'migrate' },
    });
    assert.equal(migrated.result.isError, undefined);
    assert.equal(migrated.result.structuredContent.changed, true);
    assert.equal(migrated.result.structuredContent.storageInfo.isCustom, true);
    assert.equal(migrated.result.structuredContent.storageInfo.activeDataDir, path.resolve(customDirA));
    assert.deepEqual(
      new Set(migrated.result.structuredContent.migratedFiles),
      new Set(['config.json', 'jobs.json', 'hook-state.json']),
    );
    // 验证新目录数据与旧目录备份并存，且引导指针已落盘在 baseDir
    assert.equal(JSON.parse(fs.readFileSync(path.join(customDirA, 'config.json'), 'utf8')).defaultModel, 'gpt-storage-base');
    assert.ok(fs.existsSync(path.join(baseDir, 'config.json')));
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(baseDir, 'storage-location.json'), 'utf8')).customDataDir,
      path.resolve(customDirA),
    );
  } finally {
    client1.close();
  }

  // 3. 重启 MCP Server 后自动命中 customDirA；测试目标目录已有数据冲突与 switch / overwrite 覆盖
  fs.writeFileSync(path.join(customDirB, 'config.json'), JSON.stringify({ defaultModel: 'gpt-from-dir-b' }), 'utf8');
  fs.writeFileSync(path.join(customDirB, 'jobs.json'), '[]', 'utf8');

  const client2 = startServerClient([`--default-data-dir=${baseDir}`]);
  try {
    await client2.req('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'storage-test-2', version: '1.0.0' } });
    const afterRestart = await client2.req('tools/call', {
      name: 'app_get_dashboard_state',
      arguments: { include_skills: false, include_profile: false },
    });
    assert.equal(afterRestart.result.structuredContent.storageInfo.activeDataDir, path.resolve(customDirA));
    assert.equal(afterRestart.result.structuredContent.config.defaultModel, 'gpt-storage-base');

    // 未开启 overwrite 时迁移到已有数据的 customDirB 应被阻断并返回冲突文件清单
    const conflict = await client2.req('tools/call', {
      name: 'app_set_data_dir',
      arguments: { target_dir: customDirB, mode: 'migrate', overwrite: false },
    });
    assert.equal(conflict.result.isError, true);
    assert.equal(conflict.result.structuredContent.error, 'TARGET_HAS_EXISTING_DATA');
    assert.deepEqual(new Set(conflict.result.structuredContent.existingFiles), new Set(['config.json', 'jobs.json']));

    // 改用 switch 模式直接切换到 customDirB，应读取其原有配置而不覆盖
    const switched = await client2.req('tools/call', {
      name: 'app_set_data_dir',
      arguments: { target_dir: customDirB, mode: 'switch' },
    });
    assert.equal(switched.result.isError, undefined);
    assert.equal(switched.result.structuredContent.config.defaultModel, 'gpt-from-dir-b');
    assert.equal(switched.result.structuredContent.storageInfo.activeDataDir, path.resolve(customDirB));

    // 显式 overwrite 迁移回 customDirA，应覆盖 customDirA 中的 config.json
    const overwritten = await client2.req('tools/call', {
      name: 'app_set_data_dir',
      arguments: { target_dir: customDirA, mode: 'migrate', overwrite: true },
    });
    assert.equal(overwritten.result.isError, undefined);
    assert.equal(JSON.parse(fs.readFileSync(path.join(customDirA, 'config.json'), 'utf8')).defaultModel, 'gpt-from-dir-b');

    // 恢复默认目录（switch 模式）并清除指针文件
    const resetRes = await client2.req('tools/call', {
      name: 'app_set_data_dir',
      arguments: { reset: true, mode: 'switch' },
    });
    assert.equal(resetRes.result.isError, undefined);
    assert.equal(resetRes.result.structuredContent.storageInfo.isCustom, false);
    assert.equal(resetRes.result.structuredContent.storageInfo.activeDataDir, path.resolve(baseDir));
    assert.equal(fs.existsSync(path.join(baseDir, 'storage-location.json')), false);
  } finally {
    client2.close();
  }

  // 4. 失效指针兜底：指针指向普通文件或 JSON 损坏时安全回退默认目录、输出告警且不抹除指针文件
  fs.writeFileSync(
    path.join(baseDir, 'storage-location.json'),
    JSON.stringify({ version: 1, customDataDir: filePathNotDir }),
    'utf8',
  );
  const client3 = startServerClient([`--default-data-dir=${baseDir}`]);
  try {
    await client3.req('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fallback-test', version: '1.0.0' } });
    const fb = await client3.req('tools/call', {
      name: 'app_get_dashboard_state',
      arguments: { include_skills: false, include_profile: false },
    });
    const info = fb.result.structuredContent.storageInfo;
    assert.equal(info.activeDataDir, path.resolve(baseDir));
    assert.equal(info.isCustom, false);
    assert.ok(info.fallbackWarning.length > 0);
    // 保留原指针文件不被静默删除
    assert.equal(fs.existsSync(path.join(baseDir, 'storage-location.json')), true);
  } finally {
    client3.close();
  }

  // 5. 运行中任务防护：非锁定模式下存在活跃任务时硬拦截，取消任务后允许立即切换成功
  const activeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-storage-active-'));
  t.after(() => fs.rmSync(activeDir, { recursive: true, force: true }));
  const activeClient = startServerClient([`--default-data-dir=${activeDir}`], {
    ...createFixtureCli(activeDir),
    TEMP: activeDir,
    TMP: activeDir,
    TMPDIR: activeDir,
  });
  try {
    await activeClient.req('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'active-test', version: '1.0.0' } });
    const started = await activeClient.req('tools/call', {
      name: 'codex_exec',
      arguments: {
        prompt: '运行中拦截切换测试',
        cwd: activeDir,
        sandbox: 'read-only',
        background: true,
        skip_git_repo_check: true,
        inject_rules: false,
      },
    });
    const runJobId = started.result.structuredContent.job_id;
    assert.ok(runJobId);
    const blocked = await activeClient.req('tools/call', {
      name: 'app_set_data_dir',
      arguments: { target_dir: customDirA, mode: 'switch' },
    });
    assert.equal(blocked.result.isError, true);
    assert.equal(blocked.result.structuredContent.error, 'ACTIVE_JOBS_RUNNING');

    await activeClient.req('tools/call', { name: 'codex_job_cancel', arguments: { job_id: runJobId } });
    const afterCancel = await activeClient.req('tools/call', {
      name: 'app_set_data_dir',
      arguments: { target_dir: customDirA, mode: 'switch' },
    });
    assert.equal(afterCancel.result.isError, undefined);
    assert.equal(afterCancel.result.structuredContent.storageInfo.activeDataDir, path.resolve(customDirA));
  } finally {
    activeClient.close();
  }
});
