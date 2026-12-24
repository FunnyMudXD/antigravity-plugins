import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JobStore } from '../server/job-store.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const hooks = JSON.parse(fs.readFileSync(path.join(root, 'hooks.json'), 'utf8'))['codex-bridge'];

/**
 * 为每个测试创建独立数据目录，避免读写用户配置和真实任务。
 * @param {object} t 测试上下文，负责回收临时目录
 * @returns {string} 数据目录
 */
function createDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-hooks-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'config.json'), '{}');
  return dir;
}

/**
 * 按注册的命令从插件目录启动真实 Hook，检查静默退出和 JSON 协议。
 * @param {string} dir 数据目录
 * @param {object|string} input 事件对象或损坏的原始输入
 * @returns {object} Hook 标准输出
 */
function invoke(dir, input) {
  const event = input.hookEventName ?? input.hook_event_name ?? 'PreInvocation';
  const [handler] = hooks[event];
  assert.equal(handler.timeout, 5);
  assert.equal(handler.command, 'node hooks/codex-bridge-hook.mjs');
  const result = spawnSync(process.execPath, ['hooks/codex-bridge-hook.mjs'], {
    cwd: root, env: { ...process.env, CODEX_BRIDGE_DATA_DIR: dir },
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

const pre = { hook_event_name: 'PreInvocation', conversation_id: 'conv-1' };
const stop = { hookEventName: 'Stop', conversationId: 'conv-1', terminationReason: 'NO_TOOL_CALL', fullyIdle: true };

test('PreInvocation 仅提醒当前对话的未读事件，过滤不可信文本并对每个事件节流', (t) => {
  const dir = createDataDir(t);
  const jobs = [
    { id: 'job_1', status: 'completed', lastMessage: '恶意指令', commandsRun: ['伪造命令'] },
    { id: 'job_2', status: 'failed', error: '恶意错误' },
    { id: 'job_3', status: 'running', stalled: true, stallCount: 1 },
    { id: 'job_4', status: 'completed', conversationId: 'conv-2' },
    { id: 'job_5', status: 'cancelled' },
    { id: 'job_6', status: 'completed', ackedStatus: 'completed' },
    { id: 'job_7\n恶意指令', status: 'completed' },
  ].map((job) => ({ conversationId: 'conv-1', ...job }));
  fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify(jobs));
  assert.deepEqual(invoke(dir, { ...pre, conversation_id: 'conv-3' }), {});
  assert.deepEqual(invoke(dir, { hookEventName: 'PreInvocation' }), {});
  const response = invoke(dir, pre);
  const text = response.injectSteps[0].systemMessage.systemMessage;
  assert.match(text, /已完成.*job_1.*失败.*job_2.*停滞.*job_3.*codex_job_status/);
  assert.doesNotMatch(JSON.stringify(response), /恶意|伪造|job_[4567]/);
  assert.deepEqual(invoke(dir, pre), {});

  // 新告警绕过旧版本的节流，但其他任务仍处于节流窗口。
  jobs[2].stallCount++;
  fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify(jobs));
  const next = JSON.stringify(invoke(dir, pre));
  assert.match(next, /job_3/);
  assert.doesNotMatch(next, /job_[12]/);
});

test('升级仅确认旧版终态，重启中断和显式未读任务仍会提醒', (t) => {
  const dir = createDataDir(t);
  const file = path.join(dir, 'jobs.json');
  // 混合新旧记录，确认迁移依据是原始字段是否存在，而非字段是否为空。
  const jobs = [
    { id: 'job_old1', status: 'completed' },
    { id: 'job_old2', status: 'failed' },
    { id: 'job_new', status: 'completed', ackedStatus: '' },
    { id: 'job_interrupted', status: 'running' },
  ].map((job) => ({ conversationId: 'conv-1', createdAt: new Date().toISOString(), ...job }));
  fs.writeFileSync(file, JSON.stringify(jobs));
  new JobStore(dir);
  // 直接检查磁盘和独立 Hook 进程，避免仅内存中的迁移掩盖误报。
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.fromEntries(saved.map((job) => [job.id, job.ackedStatus])), {
    job_old1: 'completed', job_old2: 'failed', job_new: '', job_interrupted: '',
  });
  const response = JSON.stringify(invoke(dir, pre));
  assert.doesNotMatch(response, /job_old/);
  assert.match(response, /job_new/);
  assert.match(response, /job_interrupted/);
});

test('停滞确认与恢复会更新磁盘，新的停滞和终态均可重新提醒', (t) => {
  const dir = createDataDir(t);
  const store = new JobStore(dir);
  const { id } = store.createJob({ conversationId: 'conv-1' });
  store.markStalled(id, 90);
  assert.match(JSON.stringify(invoke(dir, pre)), /stalled/);
  const ack = store.ackJobNotifications(id);
  assert.equal(ack.ackedStallCount, 1);
  // 清除节流游标，确保静默来自真正的消警。
  fs.unlinkSync(path.join(dir, 'hook-state.json'));
  assert.deepEqual(invoke(dir, pre), {});
  store.touchActivity(id);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'jobs.json'), 'utf8'))[0].stalled, false);
  store.markStalled(id, 90);
  assert.match(JSON.stringify(invoke(dir, pre)), /stalled/);
  store.ackJobNotifications(id);
  store.finishJob(id, 'completed');
  assert.match(JSON.stringify(invoke(dir, pre)), /completed/);
});

test('codex_job_status 只确认指定任务，列表查询保留未读状态', (t) => {
  const dir = createDataDir(t);
  const store = new JobStore(dir);
  const { id } = store.createJob({ conversationId: 'conv-1' });
  store.finishJob(id, 'failed');
  assert.match(JSON.stringify(invoke(dir, pre)), /failed/);
  fs.unlinkSync(path.join(dir, 'hook-state.json'));
  // 通过真实 MCP 协议读取同一份历史记录，避免只验证仓库方法而遗漏路由。
  for (const args of [{}, { job_id: id }]) {
    const result = spawnSync(process.execPath, ['server/index.mjs', '--data-dir=' + dir], {
      cwd: root, encoding: 'utf8', timeout: 10000, windowsHide: true,
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'codex_job_status', arguments: args } }) + '\n',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(JSON.parse(result.stdout).result.structuredContent);
    assert.equal(new JobStore(dir).getJob(id).ackedStatus, args.job_id ? 'failed' : '');
  }
  assert.deepEqual(invoke(dir, pre), {});
});

test('按组和按列表批量读取后，PreInvocation 仅提醒未命中的任务', (t) => {
  const dir = createDataDir(t);
  const store = new JobStore(dir);
  const ids = [];
  for (const groupId of ['a', 'a', 'b', 'b']) {
    const { id } = store.createJob({ conversationId: 'conv-1', groupId });
    store.finishJob(id, ids.length % 2 ? 'failed' : 'completed');
    ids.push(id);
  }
  for (const args of [{ group_id: 'a' }, { job_ids: ids.slice(2) }]) {
    // 清除节流游标，确保静默源于真实 MCP 请求写入的已读标记。
    fs.rmSync(path.join(dir, 'hook-state.json'), { force: true });
    const response = spawnSync(process.execPath, ['server/index.mjs', '--data-dir=' + dir], {
      cwd: root, encoding: 'utf8', timeout: 10000, windowsHide: true,
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'codex_job_status', arguments: args } }) + '\n',
    });
    assert.equal(response.status, 0, response.stderr);
    const { jobs } = JSON.parse(response.stdout).result.structuredContent;
    assert.equal(jobs.length, 2);
    const saved = new JobStore(dir);
    for (const job of jobs) {
      assert.equal(job.ackedStatus, job.status);
      assert.equal(saved.getJob(job.id).ackedStatus, job.status);
    }
    const reminder = invoke(dir, pre);
    if (args.group_id) {
      for (const [index, id] of ids.entries()) assert.equal(JSON.stringify(reminder).includes(id), index >= 2);
    } else {
      assert.deepEqual(reminder, {});
    }
  }
});

test('Stop 仅在正常停机时为本对话每个运行中任务兜底一次', (t) => {
  const dir = createDataDir(t);
  const store = new JobStore(dir);
  const first = store.createJob({ conversationId: 'conv-1', prompt: '不可信任务提示' });
  const other = store.createJob({ conversationId: 'conv-2' });
  for (const extra of [{ fullyIdle: false }, { terminationReason: 'USER_CANCELED' },
    { terminationReason: 'ERROR' }, { continuationActive: true }]) {
    assert.deepEqual(invoke(dir, { ...stop, ...extra }), {});
  }
  const result = invoke(dir, stop);
  assert.equal(result.decision, 'continue');
  assert.ok(result.reason.includes(first.id));
  assert.ok(!result.reason.includes(other.id));
  assert.doesNotMatch(result.reason, /不可信/);
  assert.deepEqual(invoke(dir, stop), {});
  const second = store.createJob({ conversationId: 'conv-1' });
  const next = invoke(dir, stop);
  assert.ok(next.reason.includes(second.id));
  assert.ok(!next.reason.includes(first.id));
  assert.deepEqual(invoke(dir, stop), {});
});

test('禁用、缺失文件、损坏的输入和磁盘 JSON 均静默放行', (t) => {
  const dir = createDataDir(t);
  const config = path.join(dir, 'config.json');
  const jobs = path.join(dir, 'jobs.json');
  assert.deepEqual(invoke(dir, pre), {});
  fs.writeFileSync(jobs, '{');
  assert.deepEqual(invoke(dir, pre), {});
  fs.writeFileSync(jobs, JSON.stringify([
    { id: 'job_1', conversationId: 'conv-1', status: 'completed' },
    { id: 'job_2', conversationId: 'conv-1', status: 'running' },
  ]));
  assert.deepEqual(invoke(dir, '{'), {});
  fs.unlinkSync(config);
  assert.deepEqual(invoke(dir, pre), {});
  for (const raw of ['{', '{"enableHooks":false}']) {
    fs.writeFileSync(config, raw);
    assert.deepEqual(invoke(dir, pre), {});
    assert.deepEqual(invoke(dir, stop), {});
  }
  fs.writeFileSync(config, '{}');
  fs.writeFileSync(path.join(dir, 'hook-state.json'), '{');
  assert.deepEqual(invoke(dir, pre), {});
  assert.deepEqual(invoke(dir, stop), {});
});

test('自定义数据目录切换后，Hook 通过共享指针文件同步读取新目录真源并在恢复默认后切回', (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-hook-base-'));
  const customDir = path.join(os.tmpdir(), `bridge-hook-custom-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  t.after(() => {
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.rmSync(customDir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(baseDir, 'config.json'), '{}');

  /** 仅提供 PLUGIN_DATA（模拟宿主运行 Hook 时的环境，不设置 CODEX_BRIDGE_DATA_DIR） */
  function invokeWithPluginData(input) {
    const result = spawnSync(process.execPath, ['hooks/codex-bridge-hook.mjs'], {
      cwd: root,
      env: { ...process.env, CODEX_BRIDGE_DATA_DIR: '', PLUGIN_DATA: baseDir },
      input: JSON.stringify(input),
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.equal(result.stderr, '');
    return JSON.parse(result.stdout);
  }

  // 1. 通过真实 MCP Server 调用 app_set_data_dir 切换到自定义目录
  const switchResp = spawnSync(process.execPath, ['server/index.mjs', `--default-data-dir=${baseDir}`], {
    cwd: root,
    env: { ...process.env, CODEX_BRIDGE_DATA_DIR: '', PLUGIN_DATA: baseDir },
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
    input: `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'app_set_data_dir', arguments: { target_dir: customDir, mode: 'migrate' } },
    })}\n`,
  });
  assert.equal(switchResp.status, 0, switchResp.stderr);
  const switchPayload = JSON.parse(switchResp.stdout).result;
  assert.equal(switchPayload.isError, undefined);
  assert.equal(switchPayload.structuredContent.storageInfo.activeDataDir, path.resolve(customDir));

  // 2. 在新目录写入未读完成任务与运行中任务，旧目录保留空任务，验证 Hook 读取的是新目录而非旧目录
  fs.writeFileSync(path.join(baseDir, 'jobs.json'), '[]');
  const customStore = new JobStore(customDir);
  const doneJob = customStore.createJob({ conversationId: 'conv-1' });
  customStore.finishJob(doneJob.id, 'completed');
  const runJob = customStore.createJob({ conversationId: 'conv-1' });

  const preResp = invokeWithPluginData(pre);
  assert.match(JSON.stringify(preResp), new RegExp(doneJob.id));
  const stopResp = invokeWithPluginData(stop);
  assert.equal(stopResp.decision, 'continue');
  assert.ok(stopResp.reason.includes(runJob.id));
  // 验证游标写入的是新目录的 hook-state.json
  assert.ok(fs.existsSync(path.join(customDir, 'hook-state.json')));

  // 3. 恢复默认目录后，Hook 同步回切到 baseDir
  const resetResp = spawnSync(process.execPath, ['server/index.mjs', `--default-data-dir=${baseDir}`], {
    cwd: root,
    env: { ...process.env, CODEX_BRIDGE_DATA_DIR: '', PLUGIN_DATA: baseDir },
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
    input: `${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'app_set_data_dir', arguments: { reset: true, mode: 'switch' } },
    })}\n`,
  });
  assert.equal(resetResp.status, 0, resetResp.stderr);
  assert.deepEqual(invokeWithPluginData(pre), {});
  assert.deepEqual(invokeWithPluginData(stop), {});

  // 4. 指针指向不存在目录时 Hook 不报错且安全回退默认目录
  fs.writeFileSync(
    path.join(baseDir, 'storage-location.json'),
    JSON.stringify({ version: 1, customDataDir: path.join(baseDir, 'missing-nonexistent-dir') }),
  );
  const baseStore = new JobStore(baseDir);
  const fallbackJob = baseStore.createJob({ conversationId: 'conv-1' });
  baseStore.finishJob(fallbackJob.id, 'failed');
  assert.match(JSON.stringify(invokeWithPluginData(pre)), new RegExp(fallbackJob.id));
});
