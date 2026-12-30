// Autopilot: paste a list of links, press start, done. Each link is read, written up for every
// chosen network on c0mpute, scheduled at a steady pace and published from the account's desktop
// environment. Nothing in here waits for a person:
//   - no saved persona        -> a neutral voice
//   - no credits, or c0mpute fails or answers badly -> the page's own title, description and link
//   - a page does not load    -> tried again, then skipped (the next link takes its slot)
//   - a network refuses       -> tried again later
//   - no computer is online   -> the whole schedule waits, then continues at the same pace
import { lookup } from 'node:dns/promises';
import { draftPrompt, getPlatform, graphemes, isPrivateIp, lintPost, normalizePersona } from '@profullstack/autoinfluencer';
import { COSTS } from './plans.js';
import { HttpError, newId } from './util.js';

/** Networks where a post is text and a link. The others need media, a community or a person. */
export const LINK_NETWORKS = ['bluesky', 'mastodon', 'linkedin', 'x', 'threads', 'facebook'];
export const MAX_LINKS = 2000;
const DAY = 86_400_000;
const AHEAD = DAY; // posts are written up to a day before they go out
const FETCH_TRIES = 3;
const PUBLISH_TRIES = 4;

const SCHEMA = `
create table if not exists campaigns (
  id text primary key,
  account_id text not null,
  status text not null,
  platforms text not null,
  per_day integer not null,
  next_at integer not null,
  held_since integer,
  created_at integer not null
);
create table if not exists campaign_links (
  id text primary key,
  campaign_id text not null,
  account_id text not null,
  pos integer not null,
  url text not null,
  title text,
  status text not null default 'waiting',
  tries integer not null default 0,
  next_try integer not null default 0,
  charge text,
  error text
);
create index if not exists campaign_links_q on campaign_links(campaign_id, status, pos);
create index if not exists campaign_links_url on campaign_links(account_id, url);
create table if not exists campaign_posts (
  social_id text primary key,
  link_id text not null,
  campaign_id text not null,
  tries integer not null default 0
);
create index if not exists campaign_posts_c on campaign_posts(campaign_id);
create index if not exists campaign_posts_l on campaign_posts(link_id);
create index if not exists desktop_jobs_social on desktop_jobs(social_id);
`;

// ---------------------------------------------------------------- the pasted list
/** Every link in a paste, in order, once each: one per line, CSV, Markdown, prose, bare domains. */
export function parseLinks(input) {
  const text = Array.isArray(input) ? input.join('\n') : String(input ?? '');
  const seen = new Set();
  const out = [];
  // A bare domain counts only when it is the whole line, so "node.js" in a sentence is not a link.
  const alone = new Set(text.split('\n').map((l) => l.trim().replace(/^[*-]\s+/, '')));
  for (const chunk of text.split(/[\s"'<>|]+|[,;](?=https?:\/\/|\s|$)|\]\(/)) {
    let s = chunk.replace(/^[[({*-]+/, '').replace(/[.,;:!\]}*]+$/, '');
    while (s.endsWith(')') && s.split(')').length > s.split('(').length) s = s.slice(0, -1);
    const at = s.search(/https?:\/\//i);
    if (at > 0) s = s.slice(at);
    if (at < 0) {
      if (!alone.has(chunk) || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}(?:[/?#]\S*)?$/i.test(s)) continue;
      s = `https://${s}`;
    }
    let u;
    try {
      u = new URL(s);
    } catch {
      continue;
    }
    if (u.username || u.password || !u.hostname.includes('.') || u.href.length > 2048 || seen.has(u.href)) continue;
    seen.add(u.href);
    out.push(u.href);
  }
  return out;
}

// ---------------------------------------------------------------- reading a page
const entity = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”' };
const decode = (s) =>
  String(s ?? '')
    .replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (m, d, h, n) => {
      const code = d ? Number(d) : h ? parseInt(h, 16) : null;
      if (code !== null) return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
      return entity[n.toLowerCase()] ?? m;
    })
    .replace(/\s+/g, ' ')
    .trim();

async function publicHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (/^(localhost|.*\.(local|internal|localhost))$/i.test(host)) throw Object.assign(new Error('not a public address'), { final: true });
  const found = await lookup(host, { all: true });
  if (found.some((a) => isPrivateIp(a.address))) throw Object.assign(new Error('not a public address'), { final: true });
}

/** Title, description and text of a page. `error.final` means trying again will not help. */
export async function readPage(url, { fetch: f = globalThis.fetch, check = publicHost } = {}) {
  let u = new URL(url);
  let res;
  for (let hop = 0; ; hop++) {
    if (!/^https?:$/.test(u.protocol)) throw Object.assign(new Error('not a web page'), { final: true });
    await check(u.hostname); // every hop: a redirect must not reach a private address
    res = await f(u.href, { headers: { 'user-agent': 'autoinfluencer/1 (+https://influencer.marketing.pit.world)', accept: 'text/html,*/*;q=0.5' }, redirect: 'manual', signal: AbortSignal.timeout(20_000) });
    const to = res.status >= 300 && res.status < 400 && res.headers.get('location');
    if (!to) break;
    await res.body?.cancel();
    if (hop >= 5) throw Object.assign(new Error('too many redirects'), { final: true });
    u = new URL(to, u);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw Object.assign(new Error(`the page answered ${res.status}`), { final: res.status === 404 || res.status === 410 });
  }
  const type = res.headers.get('content-type') ?? 'text/html';
  let html = '';
  if (/html|xml|text\/plain/i.test(type) && res.body) {
    const dec = new TextDecoder();
    for await (const part of res.body) {
      html += dec.decode(part, { stream: true });
      if (html.length > 600_000) break;
    }
  } else await res.body?.cancel();
  const meta = (name) => {
    for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
      if (!new RegExp(`(?:name|property)\\s*=\\s*["']?${name}["'\\s/>]`, 'i').test(tag)) continue;
      const m = tag.match(/content\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      if (m) return decode(m[1] ?? m[2]);
    }
    return '';
  };
  const title = meta('og:title') || decode(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]);
  const text = decode(html.replace(/<(script|style|noscript|svg|nav|footer|header)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' '));
  return { title: title.slice(0, 300), description: (meta('og:description') || meta('description')).slice(0, 600), text: text.slice(0, 5000) };
}

// ---------------------------------------------------------------- writing a post
const cut = (s, max) => {
  const g = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(s)].map((x) => x.segment);
  if (g.length <= max) return s;
  if (max < 2) return '';
  const head = g.slice(0, max - 1).join('');
  return `${head.replace(/\s+\S*$/, '') || head}…`.replace(/[\s,;:.–-]+…$/, '…');
};

/** A page that only takes sign-ups for something that does not exist yet: nothing to share. */
export function notOpenYet({ title = '', description = '', text = '' }) {
  return /\b(coming soon|waitlist|not open yet)\b/i.test(title) || /\b(join|sign) (up for )?the waitlist\b|^\s*coming soon\b|\bnot open yet\b/i.test(description) || /\b(is|are) not open yet\b|^.{0,120}\bcoming soon\b|\bsign the waitlist\b|\bbe first\b.{0,100}\bwaitlist\b/i.test(text.slice(0, 600));
}

/** A page that is only a sign-in screen: a visitor would see nothing. */
export const loginOnly = ({ title = '' }) => /^\s*(sign|log) ?in\b|\bstaff only\b|\bwelcome to .*webmail\b/i.test(title);

// Posts must not pass a page off as a stranger's find, or claim to have used it.
const PRETENDS = /\b(?:I|we)(?:['’]ve| have)?\s+(?:just\s+|recently\s+)?(?:found|came across|come across|discovered|stumbled|tried|tested|used|use|been using|love)\b/i;

/** What the model wrote, without URLs and without the half sentence a removed URL leaves behind. */
export function cleanBody(text) {
  return String(text)
    .replace(/\bhttps?:\/\/\S+/gi, '')
    .replace(/\[link\]/gi, '')
    .replace(/[ \t]+$/gm, '')
    .trim()
    .replace(/(^|[.!?:\n])[^.!?:\n]*\b(?:at|via|on|to|from|visit|see|here|link)\s*:?$/i, (_, end) => (end === ':' ? '.' : end))
    .trim();
}

/** Body, then disclosure, then the link, always inside the network's limit and with the link whole. */
export function compose(platform, body, url, disclosure = '', mine = false) {
  const tail = `${disclosure ? ` ${disclosure}` : ''}\n\n${mine ? 'My site: ' : ''}${url}`;
  const room = getPlatform(platform).limit - graphemes(tail);
  const clean = cut(String(body ?? '').trim(), Math.max(0, room));
  return clean ? clean + tail : tail.trim();
}

/** The post that needs no model: what the page says about itself. */
export function plainPost(platform, page, url, mine = false) {
  const title = page.title || new URL(url).hostname.replace(/^www\./, '');
  const d = page.description && !page.description.toLowerCase().startsWith(title.toLowerCase()) ? `\n\n${page.description}` : '';
  return compose(platform, title + d, url, '', mine);
}

const NEUTRAL = {
  niche: 'useful pages worth sharing',
  audience: 'people who would find the linked page useful',
  voice: 'plain, specific and friendly; never salesy',
  pillars: ['what the page offers and who it helps'],
};

export function createAutopilot({ db, ai, owner, env = process.env, fetch: f = globalThis.fetch, check }) {
  const { raw } = db;
  raw.exec(SCHEMA);
  if (!raw.prepare('pragma table_info(campaigns)').all().some((c) => c.name === 'mine')) raw.exec('alter table campaigns add column mine integer not null default 0');
  if (!raw.prepare('pragma table_info(campaigns)').all().some((c) => c.name === 'use_ai')) raw.exec('alter table campaigns add column use_ai integer not null default 1');
  const all = (sql, ...a) => raw.prepare(sql).all(...a);
  const get = (sql, ...a) => raw.prepare(sql).get(...a);
  const run = (sql, ...a) => raw.prepare(sql).run(...a);
  const J = (s) => (s ? JSON.parse(s) : null);
  const now = () => Date.now();

  const campaign = (id) => get('select * from campaigns where id = ?', id);

  /** A computer that can post: one that polled just now, or is busy with a job. */
  const computers = (accountId) => {
    const busy = new Set(all("select distinct desktop_id from desktop_jobs where account_id = ? and status = 'running'", accountId).map((r) => r.desktop_id));
    return db.desktops(accountId).filter((d) => d.online || busy.has(d.id));
  };
  /** Networks the account's computers say they can post to; null when they do not say (a browser). */
  const reachable = (accountId) => {
    const ds = db.desktops(accountId);
    if (!ds.length || ds.some((d) => !Array.isArray(d.info?.networks))) return null;
    return LINK_NETWORKS.filter((n) => ds.some((d) => d.info.networks.includes(n)));
  };

  // -------------------------------------------------------------- holding the schedule
  function hold(c) {
    if (!c.held_since) run('update campaigns set held_since = ? where id = ?', now(), c.id);
  }
  /** Move everything not sent yet by the time spent waiting, so nothing goes out in a burst. */
  function release(c) {
    if (!c.held_since) return;
    const by = now() - c.held_since;
    run("update social set at = at + ? where status = 'scheduled' and id in (select social_id from campaign_posts where campaign_id = ?)", by, c.id);
    run('update campaigns set next_at = next_at + ?, held_since = null where id = ?', by, c.id);
  }

  /** Before posts are handed out: hold campaigns that have no computer, release the ones that do. */
  function pace() {
    for (const c of all("select * from campaigns where status = 'running'")) {
      if (computers(c.account_id).length) release(c);
      else if (get("select 1 from social s join campaign_posts p on p.social_id = s.id where p.campaign_id = ? and s.status = 'scheduled' and s.at <= ?", c.id, now())) hold(c);
    }
  }
  /** May this social post go out now? Posts that are not ours always may. */
  function mayPublish(socialId) {
    const c = get('select c.* from campaign_posts p join campaigns c on c.id = p.campaign_id where p.social_id = ?', socialId);
    return !c || (c.status === 'running' && !c.held_since);
  }

  /** A post failed: put it back for later. Returns true when it will be tried again. */
  function postFailed(socialId, { busy = false } = {}) {
    const p = get('select p.tries, c.status from campaign_posts p join campaigns c on c.id = p.campaign_id where p.social_id = ?', socialId);
    if (!p || p.status === 'stopped') return false;
    // The network's own queue is full: that is not a failure, just not yet.
    if (!busy) {
      if (p.tries + 1 >= PUBLISH_TRIES) return false;
      run('update campaign_posts set tries = tries + 1 where social_id = ?', socialId);
    }
    db.setSocial(socialId, { status: 'scheduled', at: now() + (busy ? 2 : 1) * 3_600_000 });
    return true;
  }

  // -------------------------------------------------------------- writing
  async function write(c, link, page, platforms) {
    const texts = Object.fromEntries(platforms.map((p) => [p, plainPost(p, page, link.url, !!c.mine)]));
    if (!ai || !c.use_ai || !(page.description || page.text)) return texts;
    const ref = `autopilot:${link.id}:${newId(4)}`;
    const kind = db.spend(c.account_id, ref, COSTS.generation, { free: true, reason: 'autopilot' });
    if (!kind) return texts; // out of credits: the plain posts go out
    run('update campaign_links set charge = ? where id = ?', JSON.stringify({ kind, ref }), link.id);
    let used = 0;
    try {
      const saved = db.persona(c.account_id);
      const persona = normalizePersona(saved ?? { ...NEUTRAL, name: db.accountById(c.account_id)?.name || 'the account owner' });
      const prompt = draftPrompt(persona, {
        topic: `Share this page. Say what it is and who it helps, using only what the source says. ${c.mine ? 'It is the author\'s own site: write as its maker ("we", "our"), never as someone who found it.' : 'Write about the page itself, not about yourself: no "I" or "we".'} Never say you found, tried or use it. Do not write any URL and do not end with "at" or "here": the link is added for you.`,
        source: [page.title, page.description, page.text].filter(Boolean).join('\n\n').slice(0, 4000),
        platforms,
      });
      const res = await ai.generateObject({
        system: prompt.system,
        user: prompt.user,
        schema: (v) => {
          if (!Array.isArray(v?.posts) || !v.posts.some((x) => typeof x?.text === 'string' && x.text.trim())) throw new Error('expected {"posts":[...]}');
          return v;
        },
        feature: 'autoinfluencer.autopilot',
        temperature: 0.7,
        maxTokens: 2500,
        timeoutMs: Number(env.AUTOINFLUENCER_TIMEOUT_MS ?? 120_000),
      });
      const disclosure = persona.disclose ? persona.disclosure : '';
      for (const x of res.object.posts) {
        const platform = String(x?.platform ?? '').toLowerCase().trim();
        if (!platforms.includes(platform) || typeof x.text !== 'string') continue;
        // The model never decides the link: drop any it wrote, add ours.
        const body = cleanBody(x.text);
        if (graphemes(body) < 20 || PRETENDS.test(body)) continue;
        const text = compose(platform, body, link.url, disclosure, !!c.mine);
        if (!lintPost({ platform, text }, persona).ok) continue;
        texts[platform] = text;
        used++;
      }
    } catch {
      /* the plain posts go out */
    }
    if (!used) db.refund(c.account_id, kind, ref);
    return texts;
  }

  async function writeLink(c, link) {
    let page;
    try {
      page = await readPage(link.url, { fetch: f, ...(check ? { check } : {}) });
    } catch (e) {
      const tries = link.tries + 1;
      const dead = e.final || tries >= FETCH_TRIES;
      const why = e.name === 'TimeoutError' ? 'the page took too long' : e.cause?.code ? `could not reach the page (${e.cause.code})` : e.message;
      run('update campaign_links set status = ?, tries = ?, next_try = ?, error = ? where id = ?', dead ? 'failed' : 'waiting', tries, now() + tries * 10 * 60_000, String(why).slice(0, 300), link.id);
      return;
    }
    const skip = notOpenYet(page) ? 'not open yet, so not posted' : loginOnly(page) ? 'only a sign-in page, so not posted' : null;
    if (skip) return run("update campaign_links set status = 'skipped', title = ?, error = ? where id = ?", page.title || null, skip, link.id);
    const platforms = J(c.platforms);
    const texts = await write(c, link, page, platforms);
    const cur = campaign(c.id);
    if (cur.status === 'stopped') return run("update campaign_links set status = 'skipped' where id = ?", link.id);
    const at = Math.max(cur.next_at, now());
    db.tx(() => {
      for (const platform of platforms) {
        const s = db.schedule(c.account_id, { platform, text: texts[platform], link: link.url, at });
        run('insert into campaign_posts (social_id, link_id, campaign_id) values (?, ?, ?)', s.id, link.id, c.id);
      }
      run("update campaign_links set status = 'written', title = ?, error = null where id = ?", page.title || null, link.id);
      run('update campaigns set next_at = ? where id = ?', at + Math.round(DAY / c.per_day), c.id);
    });
  }

  const working = new Set();
  /** Write every link whose slot is less than a day away. Safe to call again while it runs. */
  async function work() {
    await Promise.all(
      all("select id from campaigns where status = 'running'").map(async ({ id }) => {
        if (working.has(id)) return;
        working.add(id);
        try {
          for (;;) {
            const c = campaign(id);
            if (c?.status !== 'running' || c.held_since || c.next_at > now() + AHEAD) break;
            const link = get("select * from campaign_links where campaign_id = ? and status = 'waiting' and next_try <= ? order by pos limit 1", id, now());
            if (!link) break;
            run("update campaign_links set status = 'writing' where id = ?", link.id);
            await writeLink(c, link).catch((e) => {
              console.error('[autopilot]', e);
              run("update campaign_links set status = 'waiting', next_try = ? where id = ? and status = 'writing'", now() + 10 * 60_000, link.id);
            });
          }
          finish(id);
        } finally {
          working.delete(id);
        }
      }),
    );
  }
  function finish(id) {
    if (get("select 1 from campaign_links where campaign_id = ? and status in ('waiting', 'writing')", id)) return;
    if (get("select 1 from campaign_posts p join social s on s.id = p.social_id where p.campaign_id = ? and s.status in ('scheduled', 'queued')", id)) return;
    run("update campaigns set status = 'done' where id = ? and status = 'running'", id);
  }
  /** After a restart: a link that was being written goes back in line, and its credits come back. */
  function recover() {
    for (const l of all("select * from campaign_links where status = 'writing'")) {
      const charge = J(l.charge);
      if (charge) db.refund(l.account_id, charge.kind, charge.ref);
      run("update campaign_links set status = 'waiting' where id = ?", l.id);
    }
  }

  // -------------------------------------------------------------- what people see
  /** SQL for "handed to myna, which sends it later": the time it goes out, or null. */
  const LATER = "(select max(json_extract(j.result, '$.queued_for')) from desktop_jobs j where j.social_id = s.id and j.status = 'done')";
  const iso = (t) => (t ? new Date(t).toISOString() : null);
  function view(c, { items = 100 } = {}) {
    const n = Object.fromEntries(all('select status, count(*) as n from campaign_links where campaign_id = ? group by status', c.id).map((r) => [r.status, r.n]));
    const posts = Object.fromEntries(all(`select case when s.status = 'published' and ${LATER} > ? then 'sending' else s.status end as status, count(*) as n from campaign_posts p join social s on s.id = p.social_id where p.campaign_id = ? group by 1`, iso(now()), c.id).map((r) => [r.status, r.n]));
    const total = Object.values(n).reduce((a, b) => a + b, 0);
    const linksPosted = get(`select count(distinct p.link_id) as n from campaign_posts p join social s on s.id = p.social_id where p.campaign_id = ? and s.status = 'published' and coalesce(${LATER}, '') <= ?`, c.id, iso(now())).n;
    const waiting = (n.waiting ?? 0) + (n.writing ?? 0);
    const last = get("select max(s.at) as at from campaign_posts p join social s on s.id = p.social_id where p.campaign_id = ? and s.status in ('scheduled', 'queued')", c.id).at;
    const next = get("select min(s.at) as at from campaign_posts p join social s on s.id = p.social_id where p.campaign_id = ? and s.status in ('scheduled', 'queued')", c.id).at;
    const ends = waiting ? c.next_at + (waiting - 1) * (DAY / c.per_day) : last;
    const online = computers(c.account_id).length > 0;
    const links = items
      ? // Next to go out first, then what failed, what was sent (newest first), and the rest of the list.
        all(`select id, url, title, status, error from (select l.*, case when l.status = 'writing' then 0 when l.status = 'failed' then 2 when l.status != 'written' then 4
            when exists (select 1 from campaign_posts p join social s on s.id = p.social_id where p.link_id = l.id and s.status in ('scheduled', 'queued')) then 1 else 3 end as grp
            from campaign_links l where l.campaign_id = ?) order by grp, case grp when 3 then -pos else pos end limit ?`, c.id, items)
      : [];
    const by = new Map(links.map((l) => [l.id, []]));
    for (const p of links.length ? all(`select p.link_id, s.platform, s.status, s.at, s.text, s.result_url, s.error, ${LATER} as later from campaign_posts p join social s on s.id = p.social_id where p.campaign_id = ?`, c.id) : []) {
      by.get(p.link_id)?.push({ platform: p.platform, ...(p.status === 'published' && p.later > iso(now()) ? { status: 'sending', at: p.later } : { status: p.status, at: p.later ?? iso(p.at) }), text: p.text, url: p.result_url ?? undefined, error: p.error ?? undefined });
    }
    return {
      id: c.id, status: c.status, networks: J(c.platforms), per_day: c.per_day, mine: !!c.mine, use_ai: !!c.use_ai,
      links: { total, posted: linksPosted, waiting, failed: n.failed ?? 0, skipped: n.skipped ?? 0 },
      posts: { published: posts.published ?? 0, sending: posts.sending ?? 0, scheduled: (posts.scheduled ?? 0) + (posts.queued ?? 0), failed: posts.failed ?? 0 },
      computer_online: online,
      ...(c.status === 'running' && !online ? { waiting_for: 'a connected computer: posts start by themselves when one is online, and nothing is lost meanwhile' } : {}),
      next_post_at: c.status === 'running' ? iso(next) : null,
      finishes_at: c.status === 'running' ? iso(ends) : null,
      created_at: iso(c.created_at),
      items: links.map(({ id, ...l }) => ({ ...l, title: l.title ?? undefined, error: l.error ?? undefined, posts: by.get(id) })),
    };
  }
  const theirs = (ctx, id) => {
    const o = owner(ctx);
    const c = id ? campaign(id) : get('select * from campaigns where account_id = ? order by created_at desc, rowid desc limit 1', o.id);
    if (!c || c.account_id !== o.id) throw new HttpError(404, id ? 'no such autopilot run' : 'nothing is running yet: start one with autopilot_start');
    return c;
  };

  function start(ctx, { urls, networks, per_day = 10, repeat = false, mine = false, use_ai = true }) {
    const o = owner(ctx);
    const found = parseLinks(urls);
    if (!found.length) throw new HttpError(400, 'no links found in that list');
    const known = repeat ? [] : found.filter((u) => get("select 1 from campaign_links l where l.account_id = ? and l.url = ? and l.status in ('waiting', 'writing', 'written')", o.id, u));
    const skip = new Set(known);
    const fresh = found.filter((u) => !skip.has(u));
    if (!fresh.length) throw new HttpError(409, `all ${found.length} links are already on autopilot or posted (repeat: true sends them again)`);
    if (fresh.length > MAX_LINKS) throw new HttpError(400, `${fresh.length} links; the most in one list is ${MAX_LINKS}`);
    const can = reachable(o.id);
    const wanted = networks?.length ? [...new Set(networks)] : can?.length ? can : ['bluesky', 'mastodon', 'linkedin'];
    const cannot = can ? wanted.filter((n) => !can.includes(n)) : [];
    if (cannot.length) throw new HttpError(400, `your computer is not signed in to ${cannot.join(', ')}; it can post to ${can.join(', ') || 'nothing yet'}`);
    const id = `ap_${newId(8)}`;
    db.tx(() => {
      run("insert into campaigns (id, account_id, status, platforms, per_day, next_at, created_at, mine, use_ai) values (?, ?, 'running', ?, ?, ?, ?, ?, ?)", id, o.id, JSON.stringify(wanted), per_day, now() + 2 * 60_000, now(), mine ? 1 : 0, use_ai ? 1 : 0);
      const add = raw.prepare('insert into campaign_links (id, campaign_id, account_id, pos, url) values (?, ?, ?, ?, ?)');
      fresh.forEach((u, i) => add.run(`al_${newId(8)}`, id, o.id, i, u));
    });
    if (env.NODE_ENV !== 'test') work().catch((e) => console.error('[autopilot]', e));
    return { autopilot: view(campaign(id), { items: 0 }), added: fresh.length, already_sent: known.length };
  }

  function control(ctx, { id, action, mine: own, use_ai }) {
    const c = theirs(ctx, id);
    if (action === 'pause') {
      if (c.status !== 'running') throw new HttpError(409, `it is ${c.status}`);
      hold(c);
      run("update campaigns set status = 'paused' where id = ?", c.id);
    } else if (action === 'resume') {
      if (c.status !== 'paused') throw new HttpError(409, `it is ${c.status}`);
      release(c);
      run("update campaigns set status = 'running' where id = ?", c.id);
    } else if (action === 'stop') {
      if (!['running', 'paused'].includes(c.status)) throw new HttpError(409, `it is ${c.status}`);
      db.tx(() => {
        run("update campaigns set status = 'stopped', held_since = null where id = ?", c.id);
        run("update campaign_links set status = 'skipped' where campaign_id = ? and status = 'waiting'", c.id);
        run("update social set status = 'draft' where status = 'scheduled' and id in (select social_id from campaign_posts where campaign_id = ?)", c.id);
      });
    } else if (action === 'rewrite') {
      // Every link with nothing handed over yet is written again, in the same slots.
      if (!['running', 'paused'].includes(c.status)) throw new HttpError(409, `it is ${c.status}`);
      if (working.has(c.id)) throw new HttpError(409, 'a post is being written right now: pause, then try again in a minute');
      const again = all("select l.id from campaign_links l where l.campaign_id = ? and l.status = 'written' and not exists (select 1 from campaign_posts p join social s on s.id = p.social_id where p.link_id = l.id and s.status != 'scheduled')", c.id);
      db.tx(() => {
        if (own !== undefined) run('update campaigns set mine = ? where id = ?', own ? 1 : 0, c.id);
        if (use_ai !== undefined) run('update campaigns set use_ai = ? where id = ?', use_ai ? 1 : 0, c.id);
        let first = c.next_at;
        for (const { id: lid } of again) {
          first = Math.min(first, get('select min(s.at) as at from social s join campaign_posts p on p.social_id = s.id where p.link_id = ?', lid).at);
          run('delete from social where id in (select social_id from campaign_posts where link_id = ?)', lid);
          run('delete from campaign_posts where link_id = ?', lid);
          run("update campaign_links set status = 'waiting', tries = 0, next_try = 0 where id = ?", lid);
        }
        run('update campaigns set next_at = ? where id = ?', first, c.id);
      });
    } else {
      // retry: links that never loaded, and posts that ran out of tries
      if (c.status === 'stopped') throw new HttpError(409, 'it is stopped');
      const again = all("select s.id from social s join campaign_posts p on p.social_id = s.id where p.campaign_id = ? and s.status = 'failed' order by s.at", c.id);
      const step = Math.round(DAY / c.per_day);
      db.tx(() => {
        run("update campaign_links set status = 'waiting', tries = 0, next_try = 0, error = null where campaign_id = ? and status = 'failed'", c.id);
        again.forEach(({ id: sid }, i) => {
          db.setSocial(sid, { status: 'scheduled', at: now() + i * Math.min(step, 3_600_000), error: null });
          run('update campaign_posts set tries = 0 where social_id = ?', sid);
        });
        run("update campaigns set status = 'running', next_at = max(next_at, ?) where id = ? and status = 'done'", now(), c.id);
      });
    }
    return { autopilot: view(campaign(c.id), { items: 0 }) };
  }

  const status = (ctx, { id, limit } = {}) => {
    const o = owner(ctx);
    const can = reachable(o.id);
    const none = !id && !get('select 1 from campaigns where account_id = ?', o.id);
    return {
      autopilot: none ? null : view(theirs(ctx, id), { items: limit ?? 100 }),
      runs: all('select * from campaigns where account_id = ? order by created_at desc, rowid desc limit 20', o.id).map((c) => view(c, { items: 0 })),
      computer: { added: db.desktops(o.id).length > 0, online: computers(o.id).length > 0, networks: can },
    };
  };

  return { start, status, control, work, pace, mayPublish, postFailed, recover };
}
