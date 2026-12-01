// Хранилище на Postgres (Neon). Используется, когда задан DATABASE_URL.
import { neon } from '@neondatabase/serverless';

const sql = neon(process.env.DATABASE_URL);
const J = (o) => JSON.stringify(o ?? {});
let ready = null;

export function ensure() {
  if (!ready) ready = (async () => {
    await sql`create table if not exists rp_users(id text primary key, data jsonb not null default '{}', created_at bigint not null)`;
    await sql`create table if not exists rp_config(id int primary key, data jsonb not null)`;
    await sql`create table if not exists rp_chars(id text primary key, data jsonb not null, public boolean not null default true, draft boolean not null default false, status text not null default 'ok', chats int not null default 0, created_at bigint not null)`;
    await sql`create table if not exists rp_unis(id text primary key, data jsonb not null, public boolean not null default true, status text not null default 'ok', created_at bigint not null)`;
    await sql`create table if not exists rp_personas(id text primary key, user_id text not null, data jsonb not null, created_at bigint not null)`;
    await sql`create index if not exists rp_personas_user on rp_personas(user_id)`;
    await sql`create table if not exists rp_stories(id text primary key, user_id text not null, char_id text not null, data jsonb not null, created_at bigint not null, updated_at bigint not null)`;
    await sql`create index if not exists rp_stories_user on rp_stories(user_id, updated_at desc)`;
    await sql`create table if not exists rp_msgs(id text primary key, story_id text not null, role text not null, text text not null, edited boolean not null default false, t bigint not null)`;
    await sql`create index if not exists rp_msgs_story on rp_msgs(story_id, t)`;
    await sql`alter table rp_msgs add column if not exists img text`;
    await sql`create table if not exists rp_media(id text primary key, story_id text not null, data text not null, t bigint not null)`;
    await sql`create index if not exists rp_media_story on rp_media(story_id)`;
    await sql`create table if not exists rp_mem(id text primary key, story_id text not null, type text not null, text text not null, t bigint not null)`;
    await sql`create index if not exists rp_mem_story on rp_mem(story_id, t)`;
    await sql`create table if not exists rp_usage(user_id text not null, day text not null, msgs int not null default 0, tokens int not null default 0, primary key(user_id, day))`;
    await sql`create table if not exists rp_queue(id text primary key, prio real not null, t bigint not null, beat bigint not null, run boolean not null default false)`;
    await sql`create table if not exists rp_reports(id text primary key, user_id text not null, data jsonb not null, status text not null default 'open', t bigint not null)`;
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

// ---------- config / users ----------
export async function getCfg() { const r = await sql`select data from rp_config where id = 1`; return r[0]?.data || null; }
export async function setCfg(d) { await sql`insert into rp_config(id, data) values (1, ${J(d)}::jsonb) on conflict (id) do update set data = excluded.data`; }
export async function getUser(id) { const r = await sql`select data, created_at from rp_users where id = ${id}`; return r[0] ? { id, ...r[0].data, created: Number(r[0].created_at) } : null; }
export async function putUser(id, data) { await sql`insert into rp_users(id, data, created_at) values (${id}, ${J(data)}::jsonb, ${Date.now()}) on conflict (id) do update set data = excluded.data`; }

export async function findUserByGoogle(sub) { const r = await sql`select id, data, created_at from rp_users where data->>'google' = ${sub} limit 1`; return r[0] ? { id: r[0].id, ...r[0].data, created: Number(r[0].created_at) } : null; }
export async function findUserByEmail(email) { const r = await sql`select id, data, created_at from rp_users where lower(data->>'email') = ${email} limit 1`; return r[0] ? { id: r[0].id, ...r[0].data, created: Number(r[0].created_at) } : null; }
export async function findAccountByHandle(v) { const r = await sql`select id, data from rp_users where (lower(data->>'name') = ${v} or lower(data->>'nick') = ${v}) and (data->>'google' is not null or data->>'pw' is not null) limit 1`; return r[0] ? { id: r[0].id, ...r[0].data } : null; }
export async function moveUserData(from, to) { await sql`update rp_stories set user_id = ${to} where user_id = ${from}`; await sql`update rp_personas set user_id = ${to} where user_id = ${from}`; }

// ---------- characters ----------
const rowChar = (r) => ({ ...r.data, id: r.id, public: r.public, draft: r.draft, status: r.status, chats: r.chats, created: Number(r.created_at) });
export async function listChars(all) {
  const r = all ? await sql`select * from rp_chars order by created_at desc`
                : await sql`select * from rp_chars where public and not draft and status = 'ok' order by created_at desc`;
  return r.map(rowChar);
}
export async function listCharsBy(owner) { const r = await sql`select * from rp_chars where data->>'owner' = ${owner} order by created_at desc`; return r.map(rowChar); }
export async function getChar(id) { const r = await sql`select * from rp_chars where id = ${id}`; return r[0] ? rowChar(r[0]) : null; }
export async function putChar(c) {
  const { id, public: pub = true, draft = false, status = 'ok', chats = 0, created = Date.now(), ...data } = c;
  await sql`insert into rp_chars(id, data, public, draft, status, chats, created_at) values (${id}, ${J(data)}::jsonb, ${!!pub}, ${!!draft}, ${status}, ${chats | 0}, ${created})
    on conflict (id) do update set data = excluded.data, public = excluded.public, draft = excluded.draft, status = excluded.status`;
}
export async function delChar(id) { await sql`delete from rp_chars where id = ${id}`; }
export async function incLikes(id, d) { await sql`update rp_chars set data = jsonb_set(data, '{likes}', to_jsonb(greatest(0, coalesce((data->>'likes')::int, 0) + ${d}::int))) where id = ${id}`; }
export async function incChats(id) { await sql`update rp_chars set chats = chats + 1 where id = ${id}`; }

// ---------- universes ----------
const rowUni = (r) => ({ ...r.data, id: r.id, public: r.public, status: r.status, created: Number(r.created_at) });
export async function listUnis(all) {
  const r = all ? await sql`select * from rp_unis order by created_at desc` : await sql`select * from rp_unis where public and status = 'ok' order by created_at desc`;
  return r.map(rowUni);
}
export async function listUnisBy(owner) { const r = await sql`select * from rp_unis where data->>'owner' = ${owner} order by created_at desc`; return r.map(rowUni); }
export async function getUni(id) { const r = await sql`select * from rp_unis where id = ${id}`; return r[0] ? rowUni(r[0]) : null; }
export async function putUni(u) {
  const { id, public: pub = true, status = 'ok', created = Date.now(), ...data } = u;
  await sql`insert into rp_unis(id, data, public, status, created_at) values (${id}, ${J(data)}::jsonb, ${!!pub}, ${status}, ${created})
    on conflict (id) do update set data = excluded.data, public = excluded.public, status = excluded.status`;
}
export async function delUni(id) { await sql`delete from rp_unis where id = ${id}`; }

// ---------- personas ----------
export async function listPersonas(uid) { const r = await sql`select * from rp_personas where user_id = ${uid} order by created_at`; return r.map((x) => ({ ...x.data, id: x.id })); }
export async function getPersona(uid, id) { const r = await sql`select * from rp_personas where user_id = ${uid} and id = ${id}`; return r[0] ? { ...r[0].data, id } : null; }
export async function putPersona(uid, p) { const { id, ...data } = p; await sql`insert into rp_personas(id, user_id, data, created_at) values (${id}, ${uid}, ${J(data)}::jsonb, ${Date.now()}) on conflict (id) do update set data = excluded.data where rp_personas.user_id = ${uid}`; }
export async function delPersona(uid, id) { await sql`delete from rp_personas where user_id = ${uid} and id = ${id}`; }

// ---------- stories ----------
const rowStory = (r) => ({ ...r.data, id: r.id, charId: r.char_id, userId: r.user_id, created: Number(r.created_at), updated: Number(r.updated_at) });
export async function listStories(uid) {
  const r = await sql`select s.*, (select json_build_object('id', m.id, 'role', m.role, 'text', m.text, 't', m.t) from rp_msgs m where m.story_id = s.id order by m.t desc limit 1) as last
    from rp_stories s where s.user_id = ${uid} order by s.updated_at desc limit 200`;
  return r.map((x) => ({ ...rowStory(x), last: x.last || null }));
}
export async function getStory(uid, id) { const r = await sql`select * from rp_stories where user_id = ${uid} and id = ${id}`; return r[0] ? rowStory(r[0]) : null; }
export async function putStory(st) {
  const { id, userId, charId, created = Date.now(), updated = Date.now(), last, msgs, mem, ...data } = st;
  await sql`insert into rp_stories(id, user_id, char_id, data, created_at, updated_at) values (${id}, ${userId}, ${charId}, ${J(data)}::jsonb, ${created}, ${updated})
    on conflict (id) do update set data = excluded.data, updated_at = excluded.updated_at where rp_stories.user_id = ${userId}`;
}
export async function delStory(uid, id) {
  const r = await sql`delete from rp_stories where user_id = ${uid} and id = ${id} returning id`;
  if (r.length) { await sql`delete from rp_msgs where story_id = ${id}`; await sql`delete from rp_mem where story_id = ${id}`; await sql`delete from rp_media where story_id = ${id}`; }
}

// ---------- messages ----------
export async function listMsgs(storyId, limit = 400) {
  const r = await sql`select * from (select * from rp_msgs where story_id = ${storyId} order by t desc limit ${limit}) x order by t asc`;
  return r.map((m) => ({ id: m.id, role: m.role, text: m.text, edited: m.edited, t: Number(m.t), ...(m.img ? { img: m.img } : {}) }));
}
export async function addMsg(storyId, m) { await sql`insert into rp_msgs(id, story_id, role, text, edited, t) values (${m.id}, ${storyId}, ${m.role}, ${m.text}, false, ${m.t})`; }
export async function getMsg(id) { const r = await sql`select * from rp_msgs where id = ${id}`; return r[0] ? { id, storyId: r[0].story_id, role: r[0].role, text: r[0].text, t: Number(r[0].t), img: r[0].img || null } : null; }
export async function setMsg(id, text, edited = true) { await sql`update rp_msgs set text = ${text}, edited = ${edited} where id = ${id}`; }
export async function delMsg(id) { await sql`delete from rp_media where id = (select img from rp_msgs where id = ${id})`; await sql`delete from rp_msgs where id = ${id}`; }
export async function setMsgImg(id, mid) { await sql`delete from rp_media where id = (select img from rp_msgs where id = ${id}) and id <> ${mid}`; await sql`update rp_msgs set img = ${mid} where id = ${id}`; }
export async function addMedia(storyId, data) { const id = 'i_' + Math.random().toString(36).slice(2, 12); await sql`insert into rp_media(id, story_id, data, t) values (${id}, ${storyId}, ${data}, ${Date.now()})`; return id; }
export async function getMedia(id) { const r = await sql`select story_id, data from rp_media where id = ${id}`; return r[0] ? { storyId: r[0].story_id, data: r[0].data } : null; }

// ---------- memory ----------
export async function listMem(storyId) { const r = await sql`select * from rp_mem where story_id = ${storyId} order by t`; return r.map((m) => ({ id: m.id, type: m.type, text: m.text, t: Number(m.t) })); }
export async function addMem(storyId, m) { await sql`insert into rp_mem(id, story_id, type, text, t) values (${m.id}, ${storyId}, ${m.type}, ${m.text}, ${m.t})`; }
export async function getMem(id) { const r = await sql`select * from rp_mem where id = ${id}`; return r[0] ? { id, storyId: r[0].story_id } : null; }
export async function setMem(id, type, text) { await sql`update rp_mem set type = ${type}, text = ${text} where id = ${id}`; }
export async function delMem(id) { await sql`delete from rp_mem where id = ${id}`; }
export async function clearMem(storyId) { await sql`delete from rp_mem where story_id = ${storyId}`; }

// ---------- usage / reports / stats ----------
export async function getUsage(uid, day) { const r = await sql`select msgs, tokens from rp_usage where user_id = ${uid} and day = ${day}`; return r[0] || { msgs: 0, tokens: 0 }; }
export async function addUsage(uid, day, msgs, tokens) { await sql`insert into rp_usage(user_id, day, msgs, tokens) values (${uid}, ${day}, ${msgs}, ${tokens}) on conflict (user_id, day) do update set msgs = rp_usage.msgs + ${msgs}, tokens = rp_usage.tokens + ${tokens}`; }
export async function addReport(uid, rep) { await sql`insert into rp_reports(id, user_id, data, status, t) values (${rep.id}, ${uid}, ${J(rep)}::jsonb, 'open', ${Date.now()})`; }
export async function listReports() { const r = await sql`select * from rp_reports order by t desc limit 200`; return r.map((x) => ({ ...x.data, id: x.id, status: x.status, t: Number(x.t) })); }
export async function setReport(id, status) { await sql`update rp_reports set status = ${status} where id = ${id}`; }
export async function stats() {
  const [u, c, s, m, d] = await Promise.all([
    sql`select count(*)::int n from rp_users`, sql`select count(*)::int n from rp_chars`, sql`select count(*)::int n from rp_stories`,
    sql`select count(*)::int n from rp_msgs`, sql`select day, sum(msgs)::int msgs, sum(tokens)::int tokens from rp_usage group by day order by day desc limit 30`,
  ]);
  return { users: u[0].n, chars: c[0].n, stories: s[0].n, msgs: m[0].n, days: d };
}

// ---------- очередь ИИ-запросов (общая для всех серверов Vercel) ----------
const STALE = 15000;
export async function qJoin(id, prio) { const n = Date.now(); await sql`insert into rp_queue(id, prio, t, beat, run) values (${id}, ${prio}, ${n}, ${n}, false) on conflict (id) do nothing`; }
export async function qBeat(id) { await sql`update rp_queue set beat = ${Date.now()} where id = ${id}`; }
export async function qLeave(id) { await sql`delete from rp_queue where id = ${id}`; }
export async function qAdmit(id, slots) {
  const now = Date.now(); const stale = now - STALE;
  if (Math.random() < 0.2) await sql`delete from rp_queue where beat < ${stale}`;
  // берём слот одним запросом: только если свободные слоты есть и мы среди лучших ожидающих
  const r = await sql`with live as (select * from rp_queue where beat >= ${stale}),
      free as (select greatest(0, ${slots}::int - (select count(*) from live where run)::int) as n),
      top as (select id from live where not run order by prio + (${now}::bigint - t) / 20000.0 desc, t asc limit (select n from free))
    update rp_queue set run = true where id = ${id} and id in (select id from top) returning id`;
  return r.length > 0;
}
export async function qStats() { const stale = Date.now() - STALE; const r = await sql`select count(*) filter (where run)::int as running, count(*) filter (where not run)::int as waiting from rp_queue where beat >= ${stale}`; return r[0] || { running: 0, waiting: 0 }; }
