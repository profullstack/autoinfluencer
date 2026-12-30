import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { graphemes, getPlatform } from '@profullstack/autoinfluencer';
import { openDb } from '../src/db.js';
import { createPlatform } from '../src/platform.js';
import { cleanBody, compose, loginOnly, notOpenYet, parseLinks, plainPost, readPage } from '../src/autopilot.js';
import { mynaNetworks, publishMyna } from '../../src/desktop-connector.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test('parseLinks reads any paste, in order, once each', () => {
  const got = parseLinks(`https://a.example/1
https://a.example/1
- https://a.example/2,
title,https://a.example/3,https://a.example/4
[md](https://a.example/5) and (see https://en.wikipedia.org/wiki/Foo_(bar)).
<a href="https://a.example/6">x</a>
bare.example/page
node.js is not a link, nor is me@mail.example
https://user:pw@a.example/secret http://localhost/x ftp://a.example/7`);
  assert.deepEqual(got, ['https://a.example/1', 'https://a.example/2', 'https://a.example/3', 'https://a.example/4', 'https://a.example/5', 'https://en.wikipedia.org/wiki/Foo_(bar)', 'https://a.example/6', 'https://bare.example/page']);
  assert.equal(parseLinks(Array.from({ length: 242 }, (_, i) => `https://a.example/${i}`).join('\r\n')).length, 242);
});

test('every composed post fits its network and keeps the whole link', () => {
  const url = `https://a.example/${'p'.repeat(100)}`;
  for (const p of ['x', 'bluesky', 'mastodon', 'linkedin']) {
    const t = compose(p, 'word 👍🏽 '.repeat(900), url, '(AI-assisted)');
    assert.ok(graphemes(t) <= getPlatform(p).limit, `${p} ${graphemes(t)}`);
    assert.ok(t.endsWith(`(AI-assisted)\n\n${url}`));
  }
  assert.equal(plainPost('x', { title: 'T', description: 'T is a tool' }, 'https://a.example/'), 'T\n\nhttps://a.example/');
});

test('readPage never reaches a private address, not even through a redirect', async () => {
  let hits = 0;
  const f = async () => (hits++, new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/admin' } }));
  await assert.rejects(readPage('http://127.0.0.1/x', { fetch: f }), /not a public address/);
  assert.equal(hits, 0);
  await assert.rejects(readPage('http://8.8.8.8/x', { fetch: f }), /not a public address/);
  assert.equal(hits, 1);
  await assert.rejects(readPage('http://[::1]/x', { fetch: f }), /not a public address/);
  const p = await readPage('http://8.8.8.8/', { fetch: async () => new Response(`<title>A &amp; B</title><meta content='It&#39;s good' name="description"><script>no()</script><p>Body</p>`, { headers: { 'content-type': 'text/html' } }) });
  assert.deepEqual(p, { title: 'A & B', description: "It's good", text: 'A & B Body' });
});

/** The app without HTTP: the scheduler, a paste, and a computer that posts what it is given. */
function rig({ page, ai, credits } = {}) {
  const db = openDb(':memory:');
  const account = db.upsertCoinpayAccount({ sub: 's1', email: 'a@example.com', name: 'Ada' });
  const ctx = { account };
  if (credits !== undefined) {
    db.balance(account.id);
    db.raw.prepare('update balances set credits = ? where account_id = ?').run(credits, account.id);
  }
  const f = page ?? (async (url) => new Response(`<title>Page ${new URL(url).pathname.slice(1)}</title><meta name="description" content="What this page is about.">`, { headers: { 'content-type': 'text/html' } }));
  const platform = createPlatform({ db, ai, publicUrl: 'http://127.0.0.1', env: { NODE_ENV: 'test' }, fetch: f, check: async () => {} });
  const call = (name, args = {}) => platform.tools.find((t) => t.name === name).handler(args, ctx);
  const posted = [];
  let desktop = null;
  return {
    db, ctx, platform, call, posted,
    async connect(info = {}) {
      const { desktop: d } = await call('desktop_add', { name: 'box' });
      desktop = d;
      db.seeDesktop(d.id, info);
    },
    /** Let time pass in 10-minute steps; `online` says whether the computer polls. */
    async pass(ms, { online = true, answer = () => ({ ok: true }) } = {}) {
      for (const end = Date.now() + ms; Date.now() < end; ) {
        mock.timers.tick(10 * 60_000);
        if (online && desktop) db.seeDesktop(desktop.id);
        await platform.tick();
        await platform.autopilot.work();
        await new Promise((r) => setImmediate(r));
        if (!online || !desktop) continue;
        for (let j; (j = db.claimJob(desktop.id)); ) {
          const a = answer(j.payload);
          if (a.ok) posted.push({ at: Date.now(), ...j.payload });
          platform.desktopResult(desktop, { id: j.id, ...a });
        }
      }
    },
  };
}
const clock = () => mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-30T12:00:00Z') });
const writer = () => {
  const ai = {
    calls: 0,
    generateObject: async (req) => {
      ai.calls++;
      if (ai.calls % 7 === 0) throw new Error('c0mpute is down');
      if (ai.calls % 5 === 0) return { object: req.schema({ posts: [{ platform: 'myspace', text: 'nonsense for the wrong network' }] }) };
      return { object: req.schema({ posts: ['bluesky', 'mastodon', 'linkedin'].map((platform) => ({ platform, text: `A useful page about caching, number ${ai.calls}. https://made-up.example/` })) }) };
    },
  };
  return ai;
};

test('242 pasted links go out on every network with nobody touching anything', async () => {
  clock();
  try {
    const urls = Array.from({ length: 242 }, (_, i) => `https://a.example/${i}`);
    const flaky = new Map();
    const ai = writer();
    const r = rig({
      ai, credits: 400,
      page: async (url) => {
        const n = Number(new URL(url).pathname.slice(1));
        if (n % 50 === 7) return new Response('gone', { status: 404 });
        if (n % 50 === 9 && !flaky.get(n)) return flaky.set(n, 1), new Response('later', { status: 503 });
        return new Response(`<title>Page ${n}</title><meta name="description" content="About ${n}.">`, { headers: { 'content-type': 'text/html' } });
      },
    });
    await assert.rejects(r.call('autopilot_start', { urls: urls.join('\n') }), /confirm: true/);
    await r.connect();
    const s = await r.call('autopilot_start', { urls: urls.join('\n'), per_day: 10, confirm: true });
    assert.equal(s.added, 242);
    assert.deepEqual(s.autopilot.networks, ['bluesky', 'mastodon', 'linkedin']);

    await r.pass(12 * HOUR);
    const early = (await r.call('autopilot_status')).autopilot;
    assert.ok(early.links.posted >= 4 && early.links.posted <= 7, `paced: ${early.links.posted}`);
    const left = (Date.parse(early.finishes_at) - Date.now()) / DAY; // 242 at 10 a day is 24.1 days, half a day in
    assert.ok(left > 23 && left < 24, `${left} days left`);

    let refused = 0;
    await r.pass(27 * DAY, { answer: (p) => (p.platform === 'linkedin' && refused++ % 9 === 0 ? { ok: false, busy: true, error: 'full' } : p.platform === 'mastodon' && p.link.endsWith('/20') && !r.once ? ((r.once = true), { ok: false, error: 'blip' }) : { ok: true }) });
    const done = (await r.call('autopilot_status')).autopilot;
    assert.equal(done.status, 'done');
    const dead = urls.filter((_, n) => n % 50 === 7).length;
    assert.deepEqual(done.links, { total: 242, posted: 242 - dead, waiting: 0, failed: dead, skipped: 0 });
    assert.deepEqual(done.posts, { published: (242 - dead) * 3, sending: 0, scheduled: 0, failed: 0 });
    assert.equal(new Set(r.posted.map((p) => `${p.platform} ${p.link}`)).size, r.posted.length, 'nothing went out twice');
    for (const p of r.posted) {
      assert.ok(p.text.endsWith(`\n\n${p.link}`));
      assert.doesNotMatch(p.text, /made-up/);
    }
    assert.ok(r.posted.some((p) => p.text.includes('(AI-assisted)')));
    assert.ok(r.posted.some((p) => p.text.startsWith('Page ')), 'plain posts when the model or the credits give out');
    assert.ok(r.db.balance(r.ctx.account.id).credits >= 0);

    await assert.rejects(r.call('autopilot_start', { urls: urls[0], confirm: true }), /already/);
  } finally {
    mock.timers.reset();
  }
});

test('an offline computer or a pause moves the schedule instead of bunching posts up', async () => {
  clock();
  try {
    const r = rig();
    const urls = Array.from({ length: 40 }, (_, i) => `https://a.example/${i}`);
    await r.call('autopilot_start', { urls, networks: ['bluesky'], per_day: 24, confirm: true });
    await r.pass(6 * HOUR);
    let a = (await r.call('autopilot_status')).autopilot;
    assert.equal(a.links.posted, 0);
    assert.match(a.waiting_for, /connected computer/);

    await r.connect({ via: 'myna', networks: ['bluesky', 'tsbb'] });
    await r.pass(5 * HOUR);
    assert.ok(r.posted.length >= 4 && r.posted.length <= 6, `after connecting: ${r.posted.length}`);
    const before = r.posted.length;
    await r.pass(10 * HOUR, { online: false });
    await r.pass(2 * HOUR);
    assert.ok(r.posted.length - before <= 3, `after offline: ${r.posted.length - before}`);

    await r.call('autopilot_control', { action: 'pause' });
    const paused = r.posted.length;
    await r.pass(10 * HOUR);
    assert.equal(r.posted.length, paused);
    await r.call('autopilot_control', { action: 'resume' });
    await r.pass(2 * HOUR);
    assert.ok(r.posted.length - paused <= 3);
    const gaps = r.posted.slice(1).map((p, i) => p.at - r.posted[i].at);
    assert.ok(Math.min(...gaps) >= 50 * 60_000, `closest two posts: ${Math.min(...gaps) / 60_000} min`);

    await r.call('autopilot_control', { action: 'stop' });
    const stopped = r.posted.length;
    await r.pass(5 * HOUR);
    assert.equal(r.posted.length, stopped);
    await assert.rejects(r.call('autopilot_start', { urls: 'https://b.example/', networks: ['x'], confirm: true }), /not signed in to x/);
  } finally {
    mock.timers.reset();
  }
});

test('a restart puts a half-written link back and gives its credits back', async () => {
  const r = rig({ credits: 100 });
  await r.call('autopilot_start', { urls: 'https://a.example/1', networks: ['bluesky'], confirm: true });
  const id = r.ctx.account.id;
  const kind = r.db.spend(id, 'ref1', 5, { free: false });
  r.db.raw.prepare("update campaign_links set status = 'writing', charge = ?").run(JSON.stringify({ kind, ref: 'ref1' }));
  assert.equal(r.db.balance(id).credits, 95);
  r.platform.autopilot.recover();
  assert.equal(r.db.balance(id).credits, 100);
  assert.equal((await r.call('autopilot_status')).autopilot.links.waiting, 1);
});

test('the connector posts through myna and tells a full queue from a failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'myna-'));
  const bin = join(dir, 'myna');
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs');
if (process.argv[2] === 'accounts') { console.log('ACCOUNT  NAME  NETWORK  STATUS\\nbluesky:a.example  a  Bluesky  active  \\nmastodon:b@x  b  Mastodon  banned 2026-11-02\\nbluesky:c  c  Bluesky  mirror of bluesky:a\\nlinkedin:Ada Smith  Ada Smith  LinkedIn   active'); process.exit(0); }
fs.writeFileSync(process.env.MYNA_LOG, JSON.stringify([process.argv.slice(2), fs.readFileSync(0, 'utf8')]));
const mode = process.env.MYNA_MODE;
console.log(JSON.stringify({ results: mode === 'sent' ? [{ ok: true, url: 'https://bsky.app/p/1' }] : mode === 'fail' ? [{ ok: false, error: 'bad token' }] : [], queued: mode === 'queued' ? [{ at: '2026-12-31T00:00:00Z' }] : [], skipped: mode === 'full' ? [{ reason: 'queue full', full: true }] : [] }));
process.exit(mode === 'sent' || mode === 'queued' ? 0 : 1);
`, { mode: 0o755 });
  const log = join(dir, 'log');
  const env = (MYNA_MODE) => ({ env: { ...process.env, MYNA_BIN: bin, MYNA_LOG: log, MYNA_MODE } });
  assert.deepEqual(await mynaNetworks(env('')), ['bluesky', 'linkedin']);
  const post = { platform: 'bluesky', text: '--now; rm -rf /', link: 'https://a.example/' };
  assert.equal((await publishMyna(post, env('sent'))).result.url, 'https://bsky.app/p/1');
  assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), [['post', 'bluesky', '--json'], '--now; rm -rf /\n\nhttps://a.example/']);
  assert.equal((await publishMyna(post, env('queued'))).ok, true);
  assert.deepEqual(await publishMyna(post, env('full')), { ok: false, busy: true, error: 'the myna queue for bluesky is full' });
  assert.match((await publishMyna(post, env('fail'))).error, /bad token/);
  assert.equal((await publishMyna({ platform: '--now', text: 'x' }, env('sent'))).ok, false);
});

test('own sites are always named as such, pages not open yet are skipped, rewrite replaces what is waiting', async () => {
  clock();
  try {
    assert.equal(notOpenYet({ title: 'x', description: 'Idea audits. Join the waitlist.' }), true);
    assert.equal(notOpenYet({ title: 'sans.sh: Coming Soon' }), true);
    assert.equal(notOpenYet({ title: 'sh1pt', description: 'Ship anywhere.', text: `Install now. ${'word '.repeat(200)} Join the waitlist for lifetime pricing` }), false);
    assert.equal(cleanBody('A board for agents. Sign up for the waitlist at https://a.example/'), 'A board for agents.');
    assert.equal(cleanBody('It turns logs into charts.\n\nMore here: https://a.example/'), 'It turns logs into charts.');

    let say = 'I came across a tool that sorts your invoices for you.';
    const ai = { generateObject: async (req) => ({ object: req.schema({ posts: ['bluesky', 'linkedin'].map((platform) => ({ platform, text: say })) }) }) };
    const r = rig({
      ai, credits: 400,
      page: async (url) => new Response(`<title>${url.endsWith('2') ? 'Two: Coming Soon' : 'Invoices'}</title><meta name="description" content="Sorts invoices.">`, { headers: { 'content-type': 'text/html' } }),
    });
    await r.connect();
    await r.call('autopilot_start', { urls: 'https://a.example/1 https://a.example/2 https://a.example/3', networks: ['bluesky', 'linkedin'], per_day: 24, confirm: true });
    await r.platform.autopilot.work();
    await r.call('autopilot_control', { action: 'pause' });
    let a = (await r.call('autopilot_status')).autopilot;
    assert.equal(a.links.skipped, 1);
    for (const p of a.items.flatMap((l) => l.posts)) assert.doesNotMatch(p.text, /came across/);

    say = 'We sort your invoices so you do not have to.';
    await r.call('autopilot_control', { action: 'rewrite', mine: true });
    assert.equal((await r.call('autopilot_status')).autopilot.posts.scheduled, 0);
    await r.pass(3 * HOUR);
    await r.call('autopilot_control', { action: 'resume' });
    const soon = new Date(Date.now() + 5 * HOUR).toISOString();
    await r.pass(3 * HOUR, { answer: () => ({ ok: true, result: { by: 'myna', queued_for: soon } }) });
    assert.equal(r.posted.length, 4);
    for (const p of r.posted) assert.match(p.text, /^We sort your invoices .*\n\nMy site: https:\/\/a\.example\/[13]$/s);
    a = (await r.call('autopilot_status')).autopilot;
    assert.deepEqual([a.links.posted, a.posts.published, a.posts.sending], [0, 0, 4]);
    await r.pass(3 * HOUR);
    a = (await r.call('autopilot_status')).autopilot;
    assert.deepEqual([a.links.posted, a.posts.published, a.posts.sending], [2, 4, 0]);
  } finally {
    mock.timers.reset();
  }
});

test('page text only: no model, no credits, and sign-in pages are skipped', async () => {
  assert.equal(loginOnly({ title: 'Sign in · Some AI' }), true);
  assert.equal(loginOnly({ title: 'Signing documents online' }), false);
  const ai = { generateObject: async () => assert.fail('the model was called') };
  const r = rig({ ai, credits: 100, page: async (url) => new Response(`<title>${url.endsWith('2') ? 'Log in' : 'Invoices'}</title><meta name="description" content="Sorts invoices.">`, { headers: { 'content-type': 'text/html' } }) });
  await r.call('autopilot_start', { urls: 'https://a.example/1 https://a.example/2', networks: ['bluesky'], mine: true, use_ai: false, confirm: true });
  await r.platform.autopilot.work();
  const a = (await r.call('autopilot_status')).autopilot;
  assert.deepEqual(a.items.flatMap((l) => l.posts.map((p) => p.text)), ['Invoices\n\nSorts invoices.\n\nMy site: https://a.example/1']);
  assert.equal(a.links.skipped, 1);
  const b = r.db.balance(r.ctx.account.id);
  assert.deepEqual([b.credits, b.free_left], [100, 3]);
});
