import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  validateMcpConfig,
  verifyAllMcpServers,
  verifyMcpServer,
} from '../sidecars/manager_ui/lib/mcp-validator.mjs';

test('validateMcpConfig 检查缺失端点、无效命令、占位符与 /sse 风险', () => {
  const missingCmd = validateMcpConfig({ name: 'bad-stdio', transport: 'stdio', command: '' });
  assert.equal(missingCmd.valid, false);
  assert.ok(missingCmd.checks.some((c) => c.code === 'missing_command'));

  const unknownCmd = validateMcpConfig({
    name: 'ghost',
    transport: 'stdio',
    command: 'definitely-non-existent-mcp-binary-xyz-999',
  });
  assert.equal(unknownCmd.valid, false);
  assert.ok(unknownCmd.checks.some((c) => c.code === 'command_not_found'));

  const validStdio = validateMcpConfig({
    name: 'node-ok',
    transport: 'stdio',
    command: process.execPath,
    env: { API_KEY: 'YOUR_TOKEN' },
    disabled: true,
  });
  assert.equal(validStdio.valid, true);
  assert.equal(validStdio.hasWarnings, true);
  assert.ok(validStdio.checks.some((c) => c.code === 'command_resolved'));
  assert.ok(validStdio.checks.some((c) => c.code === 'placeholder_env'));
  assert.ok(validStdio.checks.some((c) => c.code === 'server_disabled'));

  const legacySse = validateMcpConfig({
    name: 'sse-srv',
    transport: 'http',
    url: 'https://example.com/sse',
    headers: { Authorization: 'Bearer YOUR_TOKEN' },
  });
  assert.equal(legacySse.valid, true);
  assert.ok(legacySse.checks.some((c) => c.code === 'legacy_sse_unsupported'));
  assert.ok(legacySse.checks.some((c) => c.code === 'placeholder_header'));
});

test('verifyMcpServer 支持 Stdio MCP 真实握手、分页工具枚举与 tools/call 试调用', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cm-mcp-stdio-'));
  const mockServerPath = join(root, 'mock-stdio-mcp.mjs');

  // 编写一个遵循 MCP JSON-RPC 2.0 协议的最小 Stdio 测试服务端
  writeFileSync(
    mockServerPath,
    `
    import readline from 'node:readline';
    // 故意输出一行非 JSON 启动日志，验证客户端容错能力
    process.stdout.write('mock-mcp booting...\\n');
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const req = JSON.parse(line);
      if (req.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            protocolVersion: '2024-11-05',
            serverInfo: { name: 'mock-stdio-mcp', version: '0.1.0' },
            capabilities: { tools: {} },
          },
        }) + '\\n');
      } else if (req.method === 'tools/list') {
        if (!req.params?.cursor) {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              tools: [
                {
                  name: 'echo_msg',
                  description: '回显消息',
                  inputSchema: {
                    type: 'object',
                    properties: { text: { type: 'string' } },
                    required: ['text'],
                  },
                },
              ],
              nextCursor: 'page2',
            },
          }) + '\\n');
        } else {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              tools: [
                { name: 'fail_tool', description: '触发业务错误', inputSchema: { type: 'object', properties: {} } },
              ],
            },
          }) + '\\n');
        }
      } else if (req.method === 'tools/call') {
        if (req.params?.name === 'echo_msg') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              content: [{ type: 'text', text: 'ECHO:' + (req.params?.arguments?.text || '') }],
            },
          }) + '\\n');
        } else {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'simulated tool failure' }],
            },
          }) + '\\n');
        }
      }
    });
    `,
    'utf-8',
  );

  try {
    const res = await verifyMcpServer({
      name: 'mock-stdio',
      scope: 'master',
      transport: 'stdio',
      command: process.execPath,
      args: [mockServerPath],
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'ok');
    assert.equal(res.serverInfo?.name, 'mock-stdio-mcp');
    assert.equal(res.toolCount, 2);
    assert.deepEqual(res.tools.map((t) => t.name), ['echo_msg', 'fail_tool']);

    // 执行正常 tools/call 试调用
    const callOk = await verifyMcpServer(
      {
        name: 'mock-stdio',
        scope: 'master',
        transport: 'stdio',
        command: process.execPath,
        args: [mockServerPath],
      },
      { toolCall: { name: 'echo_msg', arguments: { text: 'hello' } } },
    );
    assert.equal(callOk.ok, true);
    assert.equal(callOk.toolCallResult?.ok, true);
    assert.equal(callOk.toolCallResult?.content?.[0]?.text, 'ECHO:hello');

    // 验证工具返回 isError: true 时被准确识别
    const callErr = await verifyMcpServer(
      {
        name: 'mock-stdio',
        scope: 'master',
        transport: 'stdio',
        command: process.execPath,
        args: [mockServerPath],
      },
      { toolCall: { name: 'fail_tool', arguments: {} } },
    );
    assert.equal(callErr.toolCallResult?.ok, false);
    assert.equal(callErr.toolCallResult?.isError, true);

    // 验证子进程异常退出时返回 stderr 诊断信息
    const crashScript = join(root, 'crash.mjs');
    writeFileSync(crashScript, 'console.error("missing auth token"); process.exit(2);', 'utf-8');
    const crashRes = await verifyMcpServer({
      name: 'crash-stdio',
      scope: 'master',
      transport: 'stdio',
      command: process.execPath,
      args: [crashScript],
    });
    assert.equal(crashRes.ok, false);
    assert.equal(crashRes.status, 'fail');
    assert.ok(crashRes.stderr.includes('missing auth token'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verifyMcpServer 支持 Streamable HTTP（JSON 与 SSE 响应）与批量校验', async () => {
  let deletedSession = '';
  const server = http.createServer((req, res) => {
    if (req.method === 'DELETE') {
      deletedSession = req.headers['mcp-session-id'] || '';
      res.writeHead(204);
      res.end();
      return;
    }

    let body = '';
    req.on('data', (c) => {
      body += c.toString('utf-8');
    });
    req.on('end', () => {
      const msg = JSON.parse(body || '{}');
      if (req.url === '/mcp-sse') {
        if (msg.method === 'initialize') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Mcp-Session-Id': 'sess-123',
          });
          res.end(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: '2024-11-05',
                serverInfo: { name: 'mock-http-sse', version: '2.0.0' },
                capabilities: { tools: {} },
              },
            })}\n\n`,
          );
          return;
        }
        if (msg.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }
        if (msg.method === 'tools/list') {
          assert.equal(req.headers['mcp-session-id'], 'sess-123');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [{ name: 'ping_http', description: 'HTTP Ping', inputSchema: { type: 'object', properties: {} } }],
            },
          }));
          return;
        }
        if (msg.method === 'tools/call') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: 'pong' }] },
          }));
          return;
        }
      }

      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('Unauthorized');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const httpOk = await verifyMcpServer(
      {
        name: 'http-ok',
        scope: 'master',
        transport: 'http',
        url: `http://127.0.0.1:${port}/mcp-sse`,
      },
      { toolCall: { name: 'ping_http', arguments: {} } },
    );
    assert.equal(httpOk.ok, true);
    assert.equal(httpOk.status, 'ok');
    assert.equal(httpOk.serverInfo?.name, 'mock-http-sse');
    assert.equal(httpOk.toolCount, 1);
    assert.equal(httpOk.toolCallResult?.content?.[0]?.text, 'pong');
    assert.equal(deletedSession, 'sess-123');

    const batch = await verifyAllMcpServers([
      {
        id: 'master:http-ok',
        name: 'http-ok',
        scope: 'master',
        transport: 'http',
        url: `http://127.0.0.1:${port}/mcp-sse`,
      },
      {
        id: 'master:http-disabled',
        name: 'http-disabled',
        scope: 'master',
        transport: 'http',
        url: `http://127.0.0.1:${port}/unauthorized`,
        disabled: true,
      },
      {
        id: 'master:http-401',
        name: 'http-401',
        scope: 'master',
        transport: 'http',
        url: `http://127.0.0.1:${port}/unauthorized`,
      },
    ]);

    assert.equal(batch.length, 3);
    assert.equal(batch[0].status, 'ok');
    assert.equal(batch[1].status, 'disabled');
    assert.equal(batch[2].status, 'fail');
    assert.ok(batch[2].error.includes('401'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
