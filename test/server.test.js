import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { serve } from '../src/server.js';
import { createTools } from '../src/tools.js';
import { examplePersona } from '../src/persona.js';

async function withServer(opts, fn) {
  const server = await serve({ port: 0, local: false, ...opts });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base);
  } finally {
    server.close();
  }
}

const mcp = (base, body, headers = {}) =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  });

test('HTTP API, OpenAPI and MCP streamable HTTP all serve the same tools', async () => {
  await withServer({}, async (base) => {
    assert.equal((await (await fetch(`${base}/health`)).json()).ok, true);

    const spec = await (await fetch(`${base}/openapi.json`)).json();
    assert.equal(spec.openapi, '3.1.0');
    assert.ok(spec.paths['/api/draft'].post.requestBody);

    const lint = await (await fetch(`${base}/api/lint`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ posts: [{ platform: 'x', text: 'a'.repeat(281) }] }),
    })).json();
    assert.equal(lint.results[0].ok, false);

    const bad = await fetch(`${base}/api/lint`, { method: 'POST', body: '{}' });
    assert.equal(bad.status, 400);

    const init = await mcp(base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    assert.equal(init.status, 200);
    const list = await (await mcp(base, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { 'mcp-protocol-version': '2025-06-18' })).json();
    const names = list.result.tools.map((t) => t.name);
    assert.ok(names.includes('draft') && names.includes('lint'));

    const call = await (await mcp(base, {
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'draft', arguments: { persona: examplePersona(), topic: 'CI caching', mode: 'brief' } },
    }, { 'mcp-protocol-version': '2025-06-18' })).json();
    assert.match(call.result.content[0].text, /Write the posts yourself/);
  });
});

test('authenticate and gate hooks guard /api and /mcp', async () => {
  const opts = {
    tools: createTools({ local: false }),
    authenticate: async (req) => (req.headers.authorization === 'Bearer good' ? { user: 'u1' } : null),
    gate: async (req, res, { tool }) => {
      if (tool.name !== 'draft') return true;
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'payment required' }));
      return false;
    },
  };
  await withServer(opts, async (base) => {
    const body = JSON.stringify({ persona: examplePersona(), topic: 't', mode: 'brief' });
    assert.equal((await fetch(`${base}/api/draft`, { method: 'POST', body })).status, 401);
    assert.equal((await fetch(`${base}/api/draft`, { method: 'POST', body, headers: { authorization: 'Bearer good' } })).status, 402);
    assert.equal((await fetch(`${base}/api/platforms`, { headers: { authorization: 'Bearer good' } })).status, 200);
    const gated = await mcp(base, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'draft', arguments: {} } }, { authorization: 'Bearer good' });
    assert.equal(gated.status, 402);
  });
});

// fetch() will not send Host or Sec-Fetch-Site, so speak plain HTTP.
const raw = (base, path, { method = 'GET', headers = {}, body } = {}) =>
  new Promise((resolve, reject) => {
    const req = request(base + path, { method, headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });

test('the unauthenticated local server refuses web pages and rebound hosts', async () => {
  let ran = 0;
  const tools = [{ name: 'publish_due', title: 't', description: 'd', input: {}, handler: async () => ({ ran: ++ran }) }];
  await withServer({ local: true, tools }, async (base) => {
    const { host, port } = new URL(base);
    const foreign = [
      { origin: 'https://evil.example' },
      { origin: 'null' },
      { origin: 'http://localhost:1' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
      { host: 'evil.example' },
      { host: `evil.example:${port}`, origin: `http://evil.example:${port}` },
      { host: `127.0.0.1.evil.example:${port}` },
      { host: 'evil.example@127.0.0.1' },
    ];
    for (const headers of foreign) {
      for (const [method, path] of [['OPTIONS', '/api/publish_due'], ['GET', '/api/publish_due'], ['POST', '/api/publish_due'], ['POST', '/mcp'], ['GET', '/openapi.json']]) {
        const r = await raw(base, path, { method, headers, body: method === 'POST' ? '{}' : undefined });
        assert.equal(r.status, 403, `${method} ${path} ${JSON.stringify(headers)}`);
        assert.equal(r.headers['access-control-allow-origin'], undefined);
      }
    }
    assert.equal(ran, 0);

    for (const headers of [{}, { origin: base }, { host: `localhost:${port}` }, { host: `[::1]:${port}` }, { host, 'sec-fetch-site': 'none' }]) {
      const r = await raw(base, '/api/publish_due', { method: 'POST', headers, body: '{}' });
      assert.equal(r.status, 200, JSON.stringify(headers));
      assert.equal(r.headers['access-control-allow-origin'], undefined);
    }
  });
});

test('allowedHosts and cors open the local server on purpose; hosted servers keep CORS', async () => {
  await withServer({ local: true, allowedHosts: ['Box.tunnel.example'], cors: 'https://ui.example' }, async (base) => {
    assert.equal((await raw(base, '/health', { headers: { host: 'box.tunnel.example' } })).status, 200);
    const ui = await raw(base, '/health', { headers: { origin: 'https://ui.example', 'sec-fetch-site': 'cross-site' } });
    assert.equal(ui.status, 200);
    assert.equal(ui.headers['access-control-allow-origin'], 'https://ui.example');
    assert.equal((await raw(base, '/health', { headers: { origin: 'https://evil.example' } })).status, 403);
  });
  for (const opts of [{ local: false }, { local: true, authenticate: async () => ({}) }]) {
    await withServer(opts, async (base) => {
      const r = await raw(base, '/api/platforms', { headers: { origin: 'https://chatgpt.com', host: 'app.example' } });
      assert.equal(r.status, 200);
      assert.equal(r.headers['access-control-allow-origin'], '*');
    });
  }
});
