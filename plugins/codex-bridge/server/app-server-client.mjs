import readline from 'node:readline';
import { spawnSync } from 'node:child_process';

// 精简参数包含被屏蔽的 MCP 名称，按完整启动参数隔离连接和并发握手。
const connections = new Map();
const initializing = new Map();
let shuttingDown = false;
let rateSnapshot = null;
// 保留正在优雅退出的实例，宿主同步退出时仍能清理其进程树。
const children = new Set();

/** 宿主停止接单后阻止重试及引擎降级，避免退出期间启动新进程。 */
export function ensureServerRunning() {
  if (shuttingDown) throw new Error('MCP 服务正在关闭，已停止派发任务');
}

/** 返回一分钟内的额度快照，过期后由调用方主动查询。 */
export function getRecentRateLimits() {
  return rateSnapshot && Date.now() - rateSnapshot.updatedAt < 60_000 ? rateSnapshot : null;
}

/** 从推送或查询结果中保存有效额度，返回带采集时间的快照。 */
function cacheLimits(result) {
  const limits = result?.rateLimits || result?.rateLimitsByLimitId?.codex;
  if (!limits?.primary && !limits?.secondary) throw new Error('未收到有效的额度窗口');
  rateSnapshot = { result, updatedAt: Date.now() };
  return rateSnapshot;
}

/** 管理单个子进程及其独立的请求编号、线程路由和空闲计时器。 */
export class AppServerClient {
  pending = new Map();
  activeTurns = new Map();
  nextId = 1;
  users = 0;
  stderr = '';
  closed = null;

  /** 接管由统一启动器创建的子进程，按行解码跨数据块的中文通知。 */
  constructor(child) {
    this.child = child;
    children.add(this);
    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => this.receive(line));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { this.stderr = (this.stderr + chunk).slice(-1200); });
    // 管道破裂与进程退出可能先后到达，所有路径只收敛一次。
    for (const stream of [child, child.stdin, child.stdout, child.stderr, lines]) {
      stream.on('error', (err) => this.close('管道异常：' + err.message));
    }
    // 后代进程可能持有标准流，不能等到全部管道关闭才通知任务释放写锁。
    child.once('exit', (code, signal) => {
      this.exitedAt = Date.now();
      this.close('进程退出，退出码 ' + (code ?? signal));
    });
    child.once('close', (code, signal) => {
      children.delete(this);
      this.close('进程退出，退出码 ' + (code ?? signal));
      clearTimeout(this.killTimer);
    });
  }

  /** 发送协议消息，连接关闭后拒绝向旧管道写入。 */
  send(message) {
    if (this.closed) throw this.closed;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  /** 按方法名和参数发起请求，返回响应结果，超过指定毫秒数即移除待决请求。 */
  rpc(method, params, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(this.closed);
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error('app-server ' + method + ' 请求超时'), { code: 'RPC_TIMEOUT' }));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ id, method, params });
      } catch (err) {
        this.close(err.message);
      }
    });
  }

  /** 在给定毫秒数内完成握手，初始化通知发出后才允许共享此连接。 */
  async initialize(timeoutMs = 4000) {
    const result = await this.rpc('initialize', {
      clientInfo: { name: 'codex-bridge', version: '0.3.0' },
      capabilities: { experimentalApi: true },
    }, timeoutMs);
    if (!result || typeof result !== 'object') throw new Error('initialize 返回结果无效');
    this.send({ method: 'initialized', params: {} });
  }

  /** 分发一行协议消息，优先识别反向请求，避免与本地请求编号冲突。 */
  receive(line) {
    if (this.closed) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== 'object') return;
    const { id, method, params = {}, result, error } = message;
    const target = this.activeTurns.get(params?.threadId);
    if (method && id != null) {
      this.send({ id, error: { code: -32601, message: '非交互运行，拒绝服务端请求' } });
      target?.notify('bridge/warning', { message: '已拒绝服务端请求 ' + method });
    } else if (id != null) {
      const request = this.pending.get(id);
      if (!request) return;
      this.pending.delete(id);
      clearTimeout(request.timer);
      // 明确拒绝与响应超时不同，只有前者能确认启动请求没有被接受。
      if (error) request.reject(Object.assign(new Error(error.message || JSON.stringify(error)), { code: 'RPC_REJECTED' }));
      else request.resolve(result);
    } else if (method === 'account/rateLimits/updated') {
      // 无效推送不能覆盖之前的可用快照。
      try { cacheLimits(params); } catch { /* 下次读取时主动探测。 */ }
    } else if (method && target) {
      target.notify(method, params);
    }
  }

  /** 在准备工作树、启动轮次或查询额度前占用连接，避免空闲计时器误关。 */
  retain() {
    if (this.closed) throw this.closed;
    clearTimeout(this.idleTimer);
    this.users++;
  }

  /** 释放本次占用，仅当最后一个使用者离开时重新计时。 */
  release() {
    if (--this.users || this.closed) return;
    const ms = Number(process.env.CODEX_APP_SERVER_IDLE_MS);
    this.idleTimer = setTimeout(() => this.close('空闲回收'), ms >= 0 && Number.isFinite(ms) ? ms : 300_000);
    this.idleTimer.unref();
  }

  /** 按线程编号注册通知和断线回调，返回只解绑本轮的清理函数。 */
  subscribe(threadId, handler) {
    if (this.closed) throw this.closed;
    if (this.activeTurns.has(threadId)) throw new Error('该线程已有运行中的轮次，请等待结束或使用 codex_fork');
    this.activeTurns.set(threadId, handler);
    return () => this.activeTurns.delete(threadId);
  }

  /** 记录关闭原因，拒绝待决请求并通知所有活跃轮次，然后通过输入流结束请求退出。 */
  close(reason) {
    if (this.closed) return;
    if (connections.get(this.key) === this) connections.delete(this.key);
    clearTimeout(this.idleTimer);
    this.closed = new Error(('app-server 连接断开：' + reason + ' ' + this.stderr.trim()).trim());
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(this.closed);
    }
    this.pending.clear();
    for (const handler of this.activeTurns.values()) handler.disconnect(this.closed);
    this.activeTurns.clear();
    this.child.stdin.end();
    this.killTimer = setTimeout(() => this.forceStop(), 3000);
    this.killTimer.unref();
  }

  /** 宽限期结束或宿主退出时同步终止仍存活的子进程，Windows 同时回收包装器。 */
  forceStop() {
    const child = this.child;
    if (!child.pid) return;
    const exited = child.exitCode != null || child.signalCode != null;
    if (process.platform === 'win32') {
      const options = { windowsHide: true, timeout: 3000 };
      let roots = [child.pid];
      if (exited) {
        // cmd 已退出时 taskkill 无法从原 PID 遍历子树。按父编号查找继承管道的进程，避免误杀复用该 PID 的进程。
        const query = 'Get-CimInstance Win32_Process -Filter "ParentProcessId=' + child.pid +
          '" | Where-Object { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() -le ' +
          (this.exitedAt || Date.now()) + ' } | Select-Object -ExpandProperty ProcessId';
        const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query],
          { ...options, encoding: 'utf8' });
        roots = String(result.stdout || '').trim().split(/\s+/).map(Number).filter((pid) => Number.isSafeInteger(pid) && pid > 0);
      }
      for (const pid of roots) {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { ...options, stdio: 'ignore' });
      }
    } else if (!exited) {
      child.kill('SIGTERM');
    }
  }
}

/** 使用统一启动器和精简参数建立连接，精简启动失败时仅重试一次标准参数，返回已握手实例。 */
async function startClient(spawnCodex, slimArgs) {
  for (const args of slimArgs.length ? [slimArgs, []] : [[]]) {
    ensureServerRunning();
    let client;
    try {
      client = new AppServerClient(spawnCodex(['app-server', '--stdio', ...args], { stdio: 'pipe' }));
      await client.initialize();
      client.slimRuntime = args.length > 0;
      client.slimFallback = Boolean(slimArgs.length && !args.length);
      return client;
    } catch (err) {
      client?.close('初始化失败');
      if (!args.length) throw new Error('app-server 启动或 initialize 握手失败：' + err.message);
    }
  }
}

/** 使用指定启动器与精简参数获取长连接，并发首次调用共享握手结果，使用结束后必须释放。 */
export async function acquireAppServer(spawnCodex, slimArgs = []) {
  ensureServerRunning();
  const key = JSON.stringify(slimArgs);
  let client = connections.get(key);
  if (!client) {
    if (!initializing.has(key)) {
      const ready = startClient(spawnCodex, slimArgs).then((connected) => {
        ensureServerRunning();
        if (connected.closed) throw connected.closed;
        connected.key = key;
        connections.set(key, connected);
        return connected;
      }).finally(() => initializing.delete(key));
      initializing.set(key, ready);
    }
    client = await initializing.get(key);
  }
  client.retain();
  return client;
}

/** 在指定超时内复用热连接读取额度，未启动时返回空值，避免查询动作常驻新进程。 */
export async function readHotRateLimits(timeoutMs) {
  const client = connections.values().next().value;
  if (!client) return null;
  client.retain();
  try {
    return cacheLimits(await client.rpc('account/rateLimits/read', {}, timeoutMs));
  } finally {
    client.release();
  }
}

/** 宿主关闭时停止接单并回收全部连接，退出钩子可指定同步强制清理。 */
export function shutdownAppServer(force = false) {
  shuttingDown = true;
  for (const client of children) {
    client.close('MCP 服务退出');
    if (force) client.forceStop();
  }
}
