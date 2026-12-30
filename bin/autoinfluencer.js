#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFile, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { createTools } from '../src/tools.js';
import { examplePersona, savePersona, defaultPersonaPath, loadPersona } from '../src/persona.js';
import { VERSION } from '../src/mcp.js';
import { login, logout, callRemote, readAuth, DEFAULT_URL } from '../src/remote.js';

const HELP = `autoinfluencer ${VERSION} - persona-driven social posts for every network

Usage: autoinfluencer <command> [options]

Persona
  init [--force]                      write a starter persona to ~/.autoinfluencer/persona.json
  persona                             print the saved persona

Autopilot: paste links, everything after that is automatic (hosted app, after login)
  autopilot <file|-> [--yes] [-p bluesky,linkedin] [--per-day 10]
                                      read every link, write the posts, publish them at a steady pace
  autopilot                           how far it is
  autopilot pause|resume|stop|retry

Write (add --brief to get the prompt instead of calling c0mpute)
  ideas [topic] [--count 10] [--pillar P]
  draft <topic> [-p bluesky,x] [--link URL]
  repurpose <url|file|-> [-p ...]    an article, changelog or transcript into posts
  reply <post text|-> [-p bluesky] [--author A] [--goal G]
  calendar [--days 7] [--per-day 3] [--ideas]
  lint <text|-> -p <platform> [--title T]

Queue and publish
  queue add <text|-> -p <platform> [--at ISO] [--title T] [--subreddit S]
  queue list [--status queued|sent|failed]
  run [--yes] [--limit 10]            send due posts (dry run without --yes)

Hosted app (${DEFAULT_URL}; sign in with CoinPay, pay per use)
  login [--url URL]                   sign in from this terminal (device code)
  whoami                              account, plan, credits
  persona push                        save your local persona on your account
  logout
  --remote                            run any write command on the hosted app

Platform: sites, blog, forms, bookings, shop, social, ads, reels, desktops, plans
  tui                                 every tool as menus and forms in this terminal
  tools                               list every tool on the hosted app
  call <tool> ['{json}' | key=value ...]   run any tool (call site_list, call blog_write topic="CI")
  site deploy <dir> [--site slug] [--yes]  upload a built site as a new live version
  desktop connect --token dk_...      keep this computer connected as a desktop environment
                                      (jobs run through the W3BS desktop layer: w3bs.org/desktop)
          [--via myna]                post with the accounts signed in to myna instead: no browser
  pricing                             plans, credit costs and top-ups

Surfaces
  mcp                                 MCP server over stdio
  serve [--port 8787] [--host 127.0.0.1] [--allow-host name,...]
                                      HTTP API + /mcp + /openapi.json, no sign-in; --allow-host
                                      accepts requests for another host name (a tunnel)
  platforms                           network rules

Options: --persona <file>  --json  --brief  -p/--platforms a,b  -h/--help  -v/--version
Env: C0MPUTE_API_KEY (optional; 10 free c0mpute queries a day without), AUTOINFLUENCER_HOME,
     AUTOINFLUENCER_PUBLISHER=stdout|webhook|autopost|myna, AUTOPOST_TOKEN, AUTOINFLUENCER_WEBHOOK_URL
Docs: https://github.com/profullstack/autoinfluencer`;

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  strict: false,
  options: {
    help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean', short: 'v' },
    json: { type: 'boolean' },
    brief: { type: 'boolean' },
    force: { type: 'boolean' },
    yes: { type: 'boolean', short: 'y' },
    ideas: { type: 'boolean' },
    persona: { type: 'string' },
    platforms: { type: 'string', short: 'p' },
    count: { type: 'string' },
    pillar: { type: 'string' },
    link: { type: 'string' },
    author: { type: 'string' },
    goal: { type: 'string' },
    days: { type: 'string' },
    'per-day': { type: 'string' },
    title: { type: 'string' },
    subreddit: { type: 'string' },
    at: { type: 'string' },
    status: { type: 'string' },
    limit: { type: 'string' },
    port: { type: 'string' },
    host: { type: 'string' },
    'allow-host': { type: 'string' },
    via: { type: 'string' },
    remote: { type: 'boolean', short: 'r' },
    url: { type: 'string' },
    site: { type: 'string' },
    token: { type: 'string' },
    note: { type: 'string' },
  },
});

const [cmd, ...rest] = positionals;
if (o.version) out(VERSION);
else if (o.help || !cmd || cmd === 'help') out(HELP);
else main().catch((err) => {
  process.stderr.write(`autoinfluencer: ${err?.message ?? err}\n`);
  process.exit(1);
});

async function main() {
  const tools = Object.fromEntries(createTools({ local: true }).map((t) => [t.name, t]));
  const call = (name, args) =>
    o.remote && !['platforms', 'queue_add', 'queue_list', 'publish_due'].includes(name)
      ? callRemote(name, args, { onWait: () => process.stderr.write('.') })
      : tools[name].handler(args);
  const persona = o.persona ? await loadPersona(o.persona) : undefined;
  const mode = o.brief ? 'brief' : 'auto';
  const plats = o.platforms ? o.platforms.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const num = (v) => (v == null ? undefined : Number(v));

  switch (cmd) {
    case 'init': {
      const path = defaultPersonaPath();
      if (existsSync(path) && !o.force) throw new Error(`${path} exists (use --force to overwrite)`);
      await savePersona(examplePersona(), path);
      return out(`wrote ${path}\nEdit it: name, niche, audience, voice, pillars, platforms. Then: autoinfluencer ideas`);
    }
    case 'persona':
      if (rest[0] === 'push') return print(await callRemote('persona_save', { persona: await loadPersona(o.persona) }));
      return print(o.remote ? await callRemote('persona_get', {}) : await loadPersona(o.persona));
    case 'login': {
      const auth = await login({
        url: o.url,
        onCode: (d) => process.stderr.write(`Open ${d.verification_uri}\nsign in with CoinPay and enter the code: ${d.user_code}\nwaiting…\n`),
      });
      return out(`signed in to ${auth.url}`);
    }
    case 'logout':
      return print(await logout());
    case 'whoami': {
      const auth = await readAuth();
      if (!auth) return out('not signed in (autoinfluencer login)');
      return print({ url: auth.url, ...(await callRemote('balance', {})) });
    }
    case 'platforms':
      return print(o.json ? await call('platforms', {}) : (await call('platforms', {})).platforms.map((p) => `${p.id.padEnd(11)} ${String(p.limit).padStart(6)}  ${p.notes}`).join('\n'));
    case 'ideas':
      return show(await call('ideas', { persona, topic: rest.join(' ') || undefined, count: num(o.count), pillar: o.pillar, mode }));
    case 'draft':
      return show(await call('draft', { persona, topic: rest.join(' ') || (await stdinIf('-')), link: o.link, platforms: plats, mode }));
    case 'repurpose': {
      const src = rest[0];
      if (!src) throw new Error('repurpose needs a url, a file or - for stdin');
      const args = { persona, platforms: plats, mode };
      if (/^https?:\/\//.test(src)) args.url = src;
      else args.text = src === '-' ? await stdin() : await readFile(src, 'utf8');
      return show(await call('repurpose', args));
    }
    case 'reply':
      return show(await call('reply', { persona, post: rest[0] === '-' ? await stdin() : rest.join(' '), platform: plats?.[0], author: o.author, goal: o.goal, mode }));
    case 'calendar':
      return show(await call('calendar', { persona, days: num(o.days), perDay: num(o['per-day']), withIdeas: !!o.ideas, mode }));
    case 'lint': {
      if (!plats?.length) throw new Error('lint needs -p <platform>');
      const text = rest[0] === '-' || !rest.length ? await stdin() : rest.join(' ');
      const res = await call('lint', { persona, posts: plats.map((platform) => ({ platform, text, title: o.title })) });
      show(res);
      if (res.results.some((r) => !r.ok)) process.exitCode = 2;
      return;
    }
    case 'queue': {
      const [sub, ...txt] = rest;
      if (sub === 'list') return show(await call('queue_list', { status: o.status }));
      if (sub === 'add') {
        if (!plats?.length) throw new Error('queue add needs -p <platform>');
        const text = txt[0] === '-' || !txt.length ? await stdin() : txt.join(' ');
        return show(await call('queue_add', { posts: plats.map((platform) => ({ platform, text, title: o.title, subreddit: o.subreddit, at: o.at })) }));
      }
      throw new Error('queue add | queue list');
    }
    case 'run':
      return show(await call('publish_due', { confirm: !!o.yes, limit: num(o.limit) }));
    case 'tui': {
      const { runTui } = await import('../src/tui.js');
      return runTui();
    }
    case 'tools': {
      const { loadTools, groupTools } = await import('../src/tui.js');
      const list = await loadTools(await appUrl());
      if (o.json) return print(list.map(({ name, title, description }) => ({ name, title, description })));
      for (const g of groupTools(list)) {
        out(`\n${g.name}`);
        for (const t of g.tools) out(`  ${t.name.padEnd(22)} ${t.title ?? ''}`);
      }
      return out('\nRun one: autoinfluencer call <tool> key=value ...   (or the TUI: autoinfluencer tui)');
    }
    case 'call': {
      const [name, ...kv] = rest;
      if (!name) throw new Error('call <tool> [json | key=value ...] (autoinfluencer tools lists them)');
      let args = {};
      if (kv[0] === '-') args = JSON.parse(await stdin());
      else if (kv[0]?.trim().startsWith('{')) args = JSON.parse(kv.join(' '));
      else {
        for (const pair of kv) {
          const i = pair.indexOf('=');
          if (i < 1) throw new Error(`"${pair}" is not key=value`);
          const v = pair.slice(i + 1);
          try {
            args[pair.slice(0, i)] = JSON.parse(v);
          } catch {
            args[pair.slice(0, i)] = v;
          }
        }
      }
      return print(await callRemote(name, args, { onWait: () => process.stderr.write('.') }));
    }
    case 'autopilot': {
      const say = (r) => {
        const a = r.autopilot;
        if (o.json) return print(r);
        if (!a) return out('Nothing yet. Start: autoinfluencer autopilot links.txt --yes');
        out(`${a.status}: ${a.links.posted} of ${a.links.total} links posted, ${a.posts.scheduled} posts scheduled, ${a.links.waiting} links waiting, ${a.links.failed} links and ${a.posts.failed} posts failed`);
        out(`${a.per_day} links a day on ${a.networks.join(', ')}${a.finishes_at ? `, done about ${a.finishes_at.slice(0, 10)}` : ''}`);
        if (a.waiting_for) out(`Waiting for ${a.waiting_for}`);
      };
      const [what] = rest;
      if (!what) return say(await callRemote('autopilot_status', { limit: 0 }));
      if (['pause', 'resume', 'stop', 'retry'].includes(what)) return say(await callRemote('autopilot_control', { action: what }));
      const urls = what === '-' ? await stdin() : await readFile(what, 'utf8');
      if (!o.yes) {
        return out(`${(urls.match(/https?:\/\//g) ?? []).length} links. They will be published on your accounts without asking again: add --yes to start.`);
      }
      const r = await callRemote('autopilot_start', { urls, networks: plats, per_day: num(o['per-day']), confirm: true });
      if (!o.json && r.already_sent) out(`${r.already_sent} links skipped: already sent before`);
      return say(r);
    }
    case 'pricing': {
      const p = await (await fetch(`${await appUrl()}/api/v1/pricing`)).json();
      if (o.json) return print(p);
      for (const pl of p.plans) out(`${pl.name.padEnd(8)} ${pl.contact ? `from $${pl.usd.month}/mo + $${pl.per_client_usd}/client` : `$${pl.usd.month}/mo${pl.usd.year ? ` or $${pl.usd.year}/yr` : ''}`}  ${pl.credits_monthly ? `${pl.credits_monthly} credits/mo` : pl.credits_once ? `${pl.credits_once} credits once` : ''}  ${pl.blurb}`);
      out(`\nCredits (1 = $${p.credit_usd}): ${Object.entries(p.costs).map(([k, v]) => `${k} ${v}`).join(', ')}`);
      out(`Top-ups: ${p.topups.map((t) => `${t.credits} for $${t.usd}`).join(', ')}`);
      return out(`Free: ${p.free_without_credits.join(', ')}`);
    }
    case 'site': {
      if (rest[0] !== 'deploy' || !rest[1]) throw new Error('site deploy <dir> [--site slug] [--yes]');
      return deploySite(rest[1]);
    }
    case 'desktop': {
      if (rest[0] !== 'connect') throw new Error('desktop connect --token dk_...');
      const { connect, SETUP } = await import('../src/desktop-connector.js');
      const ac = new AbortController();
      process.on('SIGINT', () => ac.abort());
      process.on('SIGTERM', () => ac.abort());
      return connect({
        url: await appUrl(),
        token: o.token ?? process.env.AUTOINFLUENCER_DESKTOP_TOKEN,
        via: o.via,
        signal: ac.signal,
        onEvent: (e) => {
          const t = new Date().toISOString().slice(11, 19);
          if (e.type === 'connected') {
            if (e.info.via === 'myna') return process.stderr.write(`${t} connected as "${e.desktop.name}" · posting through myna to ${e.info.networks.join(', ')}\n`);
            process.stderr.write(`${t} connected as "${e.desktop.name}" · W3BS broker ${e.info.broker ? 'ok' : 'NOT FOUND'} · agent browser ${e.info.browser ? 'ok' : 'not found'}\n`);
            if (!e.info.broker || !e.info.browser) process.stderr.write(`   set it up once:\n   ${SETUP.join('\n   ')}\n`);
          } else if (e.type === 'job') process.stderr.write(`${t} job ${e.job.type} ${e.job.payload?.platform ?? e.job.payload?.url ?? ''}\n`);
          else if (e.type === 'result') process.stderr.write(`${t}   ${e.ok ? 'done' : `failed: ${e.error}`}${e.result?.url ? ` ${e.result.url}` : ''}\n`);
          else if (e.type === 'log') process.stderr.write(`${t} ${e.message}\n`);
          else if (e.type === 'error') process.stderr.write(`${t} ${e.message} (retrying in ${Math.round(e.retry_in_ms / 1000)}s)\n`);
        },
      });
    }
    case 'mcp': {
      const { serveStdio } = await import('../src/mcp.js');
      return serveStdio({ local: true });
    }
    case 'serve': {
      const { serve } = await import('../src/server.js');
      const port = num(o.port) ?? 8787;
      const host = o.host ?? '127.0.0.1';
      const allowedHosts = String(o['allow-host'] ?? '').split(',').map((h) => h.trim()).filter(Boolean);
      await serve({ port, host, local: true, allowedHosts });
      process.stderr.write(`autoinfluencer listening on http://${host}:${port}  (/mcp, /api/<tool>, /openapi.json)\n`);
      return process.stderr.write('warning: no authentication: anyone who can reach this address can read the persona, queue posts and publish\n');
    }
    default:
      throw new Error(`unknown command "${cmd}" (try --help)`);
  }
}

/** The hosted app's address: --url, the signed-in one, AUTOINFLUENCER_URL, or the default. */
async function appUrl() {
  const auth = await readAuth();
  return (o.url ?? auth?.url ?? process.env.AUTOINFLUENCER_URL ?? DEFAULT_URL).replace(/\/$/, '');
}

/** Upload a folder as a new site version, in batches under the request size limit. */
async function deploySite(dir) {
  const files = [];
  const walk = async (d) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) files.push(p);
    }
  };
  if (!(await stat(dir)).isDirectory()) throw new Error(`${dir} is not a folder`);
  await walk(dir);
  const rel = (p) => relative(dir, p).split(sep).join('/');
  if (!files.some((p) => rel(p) === 'index.html')) throw new Error(`${dir} has no index.html at its root`);
  const total = (await Promise.all(files.map((p) => stat(p)))).reduce((n, s) => n + s.size, 0);
  out(`${files.length} files, ${(total / 1024).toFixed(0)} KB from ${dir}${o.site ? ` to ${o.site}` : ''}`);
  if (!o.yes) return out('dry run: add --yes to make this the live version');
  let batch = [];
  let size = 0;
  let deploy;
  let res;
  const send = async (finish) => {
    res = await callRemote('site_deploy', { site: o.site, files: batch, deploy, finish, confirm: finish || undefined, note: o.note });
    deploy = res.deploy ?? deploy;
    batch = [];
    size = 0;
  };
  for (const [i, p] of files.entries()) {
    const buf = await readFile(p);
    batch.push({ path: rel(p), content: buf.toString('base64'), encoding: 'base64' });
    size += buf.length;
    if (size > 600_000 && i < files.length - 1) {
      await send(false);
      process.stderr.write(`  uploaded ${i + 1}/${files.length}\n`);
    }
  }
  await send(true);
  return out(`version ${res.version} is live: ${res.url}`);
}

function out(s) {
  process.stdout.write(`${s}\n`);
}
function print(v) {
  out(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
}

/** Human output unless --json: briefs as Markdown, posts with their lint verdicts. */
function show(res) {
  if (o.json) return print(res);
  if (res.mode === 'brief') {
    if (res.note) process.stderr.write(`${res.note}\n\n`);
    return out(res.brief);
  }
  if (res.posts) {
    for (const p of res.posts) {
      out(`── ${p.platform}${p.title ? ` · ${p.title}` : ''} (${p.lint.length}/${p.lint.limit}) ${p.lint.ok ? 'ok' : 'NEEDS WORK'}`);
      out(p.thread ? p.thread.join('\n\n') : p.text);
      for (const e of p.lint.errors) out(`  ✗ ${e}`);
      for (const w of p.lint.warnings) out(`  ! ${w}`);
      out('');
    }
    return;
  }
  if (res.ideas) return out(res.ideas.map((i, n) => `${n + 1}. [${i.pillar ?? ''}/${i.format ?? ''}] ${i.hook}\n   ${i.angle ?? ''}`).join('\n'));
  if (res.slots) return out(res.slots.map((s) => `${s.at.slice(0, 16).replace('T', ' ')}  ${s.platform.padEnd(10)} ${s.kind.padEnd(6)} ${s.idea?.hook ?? s.pillar ?? s.task}`).join('\n'));
  if (res.results) {
    return out(res.results.map((r) => [`${r.platform}: ${r.ok ? 'ok' : 'fails'} (${r.length}/${r.limit})`, ...r.errors.map((e) => `  ✗ ${e}`), ...r.warnings.map((w) => `  ! ${w}`)].join('\n')).join('\n'));
  }
  if (res.text && res.platform) {
    out(res.text);
    if (res.why) process.stderr.write(`\nwhy: ${res.why}\n`);
    return;
  }
  print(res);
}

async function stdin() {
  if (process.stdin.isTTY) throw new Error('expected text on stdin');
  let s = '';
  for await (const c of process.stdin) s += c;
  return s.trim();
}
async function stdinIf(flag) {
  return rest.includes(flag) ? stdin() : undefined;
}
