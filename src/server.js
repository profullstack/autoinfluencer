import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { createTools, inputJsonSchema } from './tools.js';
import { handleMcpHttp, VERSION } from './mcp.js';

/**
 * The HTTP surface:
 *   GET  /health
 *   GET  /openapi.json      OpenAPI 3.1 for ChatGPT GPT Actions and plain HTTP clients
 *   POST /api/<tool>        JSON body = tool input, response = tool output
 *   POST /mcp               MCP streamable HTTP (ChatGPT connectors, Claude.ai custom
 *                           connectors, c0mpute chat plugins, any remote MCP client)
 *
 * Hooks let a host add auth and payment without forking:
 *   authenticate(req) -> ctx | null      throw or return null to send 401
 *   gate(req, res, { tool, ctx }) -> bool  return false after writing a response (e.g. 402)
 *
 * With the local tools (persona file, queue, publishing) and no authenticate hook, web pages are
 * kept out: no wildcard CORS, and requests with a foreign Origin or Host get 403. `allowedHosts`
 * adds host names (a tunnel, a LAN name); an explicit `cors` origin lets that origin call in.
 */
export function createHandler(opts = {}) {
  const tools = opts.tools ?? createTools(opts);
  const byName = new Map(tools.map((t) => [t.name, t]));
  const baseUrl = opts.baseUrl;
  const guarded = (opts.local ?? !opts.tools) && !opts.authenticate;
  const allowedHosts = new Set((opts.allowedHosts ?? []).map((h) => h.toLowerCase()));

  return async function handler(req, res) {
    if (guarded) {
      const refused = refuse(req, allowedHosts, opts.cors);
      if (refused) return json(res, 403, { error: refused });
    }
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    if (!guarded || opts.cors) cors(res, opts.cors);
    if (req.method === 'OPTIONS') return end(res, 204);
    try {
      if (url.pathname === '/health') return json(res, 200, { ok: true, version: VERSION });
      if (url.pathname === '/openapi.json') {
        return json(res, 200, openapi(tools, baseUrl ?? `${proto(req)}://${req.headers.host}`, opts.info));
      }

      let ctx = {};
      const needsAuth = url.pathname === '/mcp' || url.pathname.startsWith('/api/');
      if (needsAuth && opts.authenticate) {
        try {
          ctx = await opts.authenticate(req);
        } catch {
          ctx = null;
        }
        if (!ctx) {
          if (opts.unauthorized) return opts.unauthorized(req, res);
          res.setHeader('www-authenticate', 'Bearer');
          return json(res, 401, { error: 'unauthorized' });
        }
      }

      if (url.pathname === '/mcp') {
        const body = req.method === 'POST' ? await readJson(req) : undefined;
        const call = body?.method === 'tools/call' ? byName.get(body.params?.name) : null;
        if (call && opts.gate && (await opts.gate(req, res, { tool: call, ctx, args: body.params?.arguments })) === false) return;
        return handleMcpHttp(req, res, body, { tools, context: ctx });
      }

      const m = url.pathname.match(/^\/api\/([a-z_]+)$/);
      if (m) {
        const tool = byName.get(m[1]);
        if (!tool) return json(res, 404, { error: `no tool ${m[1]}` });
        if (req.method !== 'POST' && req.method !== 'GET') return json(res, 405, { error: 'use POST' });
        const args = req.method === 'POST' ? (await readJson(req)) ?? {} : Object.fromEntries(url.searchParams);
        if (opts.gate && (await opts.gate(req, res, { tool, ctx, args })) === false) return;
        const { z } = await import('zod');
        const parsed = z.object(tool.input).safeParse(args);
        if (!parsed.success) return json(res, 400, { error: 'invalid input', issues: parsed.error.issues });
        return json(res, 200, await tool.handler(parsed.data, ctx));
      }

      if (opts.fallback) return opts.fallback(req, res);
      if (url.pathname === '/') {
        return json(res, 200, {
          name: 'autoinfluencer',
          version: VERSION,
          mcp: '/mcp',
          openapi: '/openapi.json',
          tools: tools.map((t) => t.name),
        });
      }
      return json(res, 404, { error: 'not found' });
    } catch (err) {
      if (!res.headersSent) return json(res, err?.status ?? 500, { error: String(err?.message ?? err) });
      res.end();
    }
  };
}

export function serve({ port = 8787, host = '127.0.0.1', ...opts } = {}) {
  const allowedHosts = [...(opts.allowedHosts ?? []), host];
  const server = createServer(createHandler({ ...opts, allowedHosts }));
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

export function openapi(tools, serverUrl, info = {}) {
  const paths = {};
  for (const t of tools) {
    paths[`/api/${t.name}`] = {
      post: {
        operationId: t.name,
        summary: t.title,
        description: t.description,
        ...(t.annotations?.readOnlyHint ? {} : { 'x-openai-isConsequential': true }),
        requestBody: { required: true, content: { 'application/json': { schema: inputJsonSchema(t) } } },
        responses: { 200: { description: 'Tool result', content: { 'application/json': { schema: { type: 'object' } } } } },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'autoinfluencer',
      version: VERSION,
      description: 'Persona-driven social posts for every network: ideas, drafts, repurposing, replies, calendars and linting.',
      ...info,
    },
    servers: [{ url: serverUrl }],
    paths,
  };
}

function proto(req) {
  return req.headers['x-forwarded-proto']?.split(',')[0] ?? (req.socket?.encrypted ? 'https' : 'http');
}

/**
 * Why a request to the unauthenticated local server is refused, or null.
 * The Host check stops DNS rebinding: that needs a name the attacker controls, so loopback names
 * and IP literals are safe. Clients that are not browsers send neither Origin nor Sec-Fetch-Site.
 */
function refuse(req, allowedHosts, corsOrigin) {
  const name = hostname(req.headers.host);
  if (!name || !(name === 'localhost' || isIP(name) || allowedHosts.has(name))) {
    return 'host not allowed (start with --allow-host <name> to accept it)';
  }
  if (corsOrigin === '*') return null;
  const { origin } = req.headers;
  if (origin !== undefined) {
    const same = /^https?:\/\//.test(origin) && origin.replace(/^https?:\/\//, '').toLowerCase() === req.headers.host.toLowerCase();
    return same || origin === corsOrigin ? null : 'cross-origin request refused';
  }
  const site = req.headers['sec-fetch-site'];
  return !site || site === 'same-origin' || site === 'none' ? null : 'cross-origin request refused';
}

/** Host header without the port; IPv6 without brackets. */
function hostname(host) {
  const m = /^(?:\[([0-9a-f:.]+)\]|([^\s:/?#@[\]\\]+))(?::\d+)?$/i.exec(host ?? '');
  return m ? (m[1] ?? m[2]).toLowerCase() : null;
}

function cors(res, origin = '*') {
  res.setHeader('access-control-allow-origin', origin);
  res.setHeader('access-control-allow-headers', 'authorization, content-type, mcp-session-id, mcp-protocol-version, x-payment, payment-signature');
  res.setHeader('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('access-control-expose-headers', 'mcp-session-id, www-authenticate, x-payment-response, payment-required');
}

function end(res, status) {
  res.writeHead(status);
  res.end();
}

export function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

export async function readJson(req, limit = 1_000_000) {
  if (req.body !== undefined) return req.body;
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('invalid JSON'), { status: 400 });
  }
}
