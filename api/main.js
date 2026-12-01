// Единая серверная функция AI Roleplay. Все запросы /api/* попадают сюда (см. vercel.json).
import { createHmac, randomBytes, timingSafeEqual, createHash, scryptSync } from 'node:crypto';
import * as AI from '../lib/ai.js';
import { verifyGoogle } from '../lib/google.js';
import { systemPrompt, chatMessages, userNameOf, fill, MEMT, REL, stage } from '../lib/prompt.js';

let S = null; // хранилище загружается при первом запросе
const loadStore = async () => (S ||= process.env.DATABASE_URL ? await import('../lib/store-pg.js') : await import('../lib/store-mem.js'));

const SECRET = process.env.SESSION_SECRET || 'dev-only-secret-change-me';
const GOOGLE_ID = process.env.GOOGLE_CLIENT_ID || '';
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const DEF_CFG = {
  genres: [{ id: 'Romance', name: 'Романтика', rom: true }, { id: 'Fantasy', name: 'Фэнтези' }, { id: 'Mystery', name: 'Мистика' }, { id: 'Detective', name: 'Детектив' }],
  autoMod: true, blocked: '', allowSubs: false, memEvery: 2, requireLogin: true,
  // msgs: ответов в день (0 = без лимита); delay: секунд «обдумывания»; cps: скорость печати, символов в секунду (0 = мгновенно)
  limits: { free: { msgs: 0, mem: 20, delay: 6, cps: 40 }, premium: { msgs: 0, mem: 80, delay: 0, cps: 0 }, creator: { msgs: 0, mem: 150, delay: 0, cps: 0 } },
};
const RATINGS = ['Все возрасты', '13+', '16+'];
const CHAR_TEXT = { name: 80, gender: 40, pronouns: 40, tagline: 200, looks: 1500, personality: 1500, bio: 3000, interests: 1000, speech: 1000, behavior: 1000, relations: 1000, greeting: 2000, scenario: 1500, examples: 3000 };
const UNI_TEXT = { name: 80, desc: 1000, history: 3000, rules: 2000, locations: 2000, events: 2000, orgs: 1500, culture: 1500, lore: 3000, links: 1500 };
const PERSONA_KEYS = ['name', 'gender', 'pronouns', 'age', 'short', 'hair', 'eyes', 'features', 'clothes', 'height', 'extra', 'traits', 'temper', 'behavior', 'interests', 'habits', 'prefs', 'manner', 'bio', 'backstory', 'occupation', 'hobbies', 'other'];

// ---------- утилиты ----------
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new HttpError(status, msg); };
const uid = (p = '') => p + randomBytes(9).toString('base64url');
const today = () => new Date().toISOString().slice(0, 10);
const str = (v, n) => String(v ?? '').slice(0, n);
const hmac = (v) => createHmac('sha256', SECRET).update(v).digest('base64url');
const sign = (v) => v + '.' + hmac(v).slice(0, 32);
const unsign = (s) => { if (!s) return null; const i = s.lastIndexOf('.'); if (i < 0) return null; const v = s.slice(0, i), m = s.slice(i + 1), e = hmac(v).slice(0, 32); return m.length === e.length && timingSafeEqual(Buffer.from(m), Buffer.from(e)) ? v : null; };
const adminTag = () => 'admin:' + createHash('sha256').update(process.env.ADMIN_PASSWORD || '').digest('hex').slice(0, 10);
const cookies = (req) => Object.fromEntries((req.headers.get('cookie') || '').split(';').map((c) => c.trim().split('=')).filter((x) => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const cookie = (req, name, val, maxAge) => `${name}=${encodeURIComponent(val)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${new URL(req.url).protocol === 'https:' ? '; Secure' : ''}`;
const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra } });
const readJson = async (req) => { try { return await req.json(); } catch { return {}; } };

const PLANS = ['free', 'premium', 'creator'];
const pubCfg = (C) => { const { ownerSub, ownerEmail, ownerAt, ...rest } = C; return rest; };
async function cfg() { const c = await S.getCfg(); return { ...DEF_CFG, ...(c || {}), limits: Object.fromEntries(PLANS.map((p) => [p, { ...DEF_CFG.limits[p], ...(c?.limits?.[p] || {}) }])) }; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const romIds = (C) => new Set(C.genres.filter((g) => g.rom).map((g) => g.id));
const isRomance = (c, C) => (c.genres || []).some((g) => romIds(C).has(g)) || c.rating === '16+';
function modCheck(C, texts) { if (!C.autoMod) return null; const bl = String(C.blocked || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean); const all = texts.join(' ').toLowerCase(); return bl.find((w) => all.includes(w)) || null; }

async function session(req) {
  const ck = cookies(req); const set = [];
  let id = unsign(ck.rp_uid);
  if (!id) { id = uid('u_'); set.push(cookie(req, 'rp_uid', sign(id), 60 * 60 * 24 * 365 * 3)); }
  let user = await S.getUser(id);
  if (!user) { user = { nick: 'guest' + randomBytes(2).toString('hex'), age: null, plan: 'free' }; await S.putUser(id, user); user = { ...user, id }; }
  // Админ: если вход через Google настроен — только аккаунт-владелец (активирован кодом один раз) или почта из ADMIN_EMAILS.
  // Пока Google не настроен — временный вход по паролю ADMIN_PASSWORD.
  const C = await cfg();
  const admin = GOOGLE_ID
    ? (!!user.google && (C.ownerSub === user.google || (!!user.email && ADMIN_EMAILS.includes(user.email))))
    : (!!process.env.ADMIN_PASSWORD && unsign(ck.rp_adm) === adminTag());
  return { id, user, admin, set };
}

// ---------- очистка входных данных ----------
function cleanChar(b, C, old) {
  const c = { id: old?.id || uid('c_') };
  for (const [k, n] of Object.entries(CHAR_TEXT)) c[k] = str(b[k], n).trim();
  c.age = Math.max(1, Math.min(100000, parseInt(b.age) || 0));
  const gids = new Set(C.genres.map((g) => g.id));
  c.genres = (Array.isArray(b.genres) ? b.genres : []).map(String).filter((g) => gids.has(g)).slice(0, 6);
  c.tags = (Array.isArray(b.tags) ? b.tags : []).map((t) => str(t, 30).trim()).filter(Boolean).slice(0, 12);
  c.rating = RATINGS.includes(b.rating) ? b.rating : '13+';
  c.universeId = str(b.universeId, 40);
  c.hue = Math.round(Number(b.hue) || 0) % 360;
  const img = (v) => (typeof v === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(v) && v.length < 400000 ? v : '');
  c.img = img(b.img);
  c.gallery = (Array.isArray(b.gallery) ? b.gallery : []).map(img).filter(Boolean).slice(0, 3);
  c.public = b.public !== false; c.draft = !!b.draft; c.status = b.status === 'hidden' ? 'hidden' : 'ok';
  if (old) { c.chats = old.chats; c.created = old.created; }
  if (!c.name) fail(400, 'Укажите имя персонажа');
  if (!c.genres.length) fail(400, 'Выберите хотя бы один жанр');
  if (isRomance(c, C) && c.age < 18) fail(400, 'Романтика и рейтинг 16+ доступны только для персонажей от 18 лет');
  if ((c.genres || []).some((g) => romIds(C).has(g)) && c.rating === 'Все возрасты') c.rating = '16+';
  return c;
}
function cleanUni(b, old) {
  const u = { id: old?.id || uid('w_') };
  for (const [k, n] of Object.entries(UNI_TEXT)) u[k] = str(b[k], n).trim();
  u.hue = Math.round(Number(b.hue) || 0) % 360;
  u.img = typeof b.img === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(b.img) && b.img.length < 600000 ? b.img : '';
  u.public = b.public !== false; u.status = b.status === 'hidden' ? 'hidden' : 'ok';
  if (old) u.created = old.created;
  if (!u.name) fail(400, 'Укажите название вселенной');
  return u;
}
const cleanPersona = (b, id) => { const p = { id }; for (const k of PERSONA_KEYS) p[k] = str(b[k], k === 'bio' || k === 'backstory' ? 2000 : 600).trim(); p.hue = Math.round(Number(b.hue) || 0) % 360; p.img = typeof b.img === 'string' && /^data:image\//.test(b.img) && b.img.length < 400000 ? b.img : ''; if (!p.name) fail(400, 'Укажите имя образа'); return p; };
const STORY_TEXT = { title: 120, scenario: 2000, place: 300, mood: 300, backstory: 2000, rules: 1500, summary: 2000 };

// ---------- маршруты ----------
const routes = [];
const on = (method, pattern, fn, opt = {}) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn, ...opt });
const needAdmin = (ctx) => { if (!ctx.admin) fail(403, 'Только для администратора'); };
const loggedIn = (u) => !!(u.google || u.pw);
const needLogin = async (ctx) => { if (ctx.admin || loggedIn(ctx.user)) return; const C = await cfg(); if (C.requireLogin !== false) fail(401, 'Войдите или зарегистрируйтесь, чтобы общаться с персонажами'); };
const authInfo = (u) => ({ google: !!GOOGLE_ID, clientId: GOOGLE_ID || null, loggedIn: loggedIn(u), via: u.google ? 'google' : u.pw ? 'email' : null, email: u.email || null, name: u.gname || u.name || null, picture: u.picture || null });
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const hashPw = (pw, salt = randomBytes(16).toString('hex')) => salt + ':' + scryptSync(String(pw), salt, 32).toString('hex');
const checkPw = (pw, stored) => { if (!stored) return false; const [salt, h] = stored.split(':'); const a = Buffer.from(hashPw(pw, salt).split(':')[1], 'hex'), b = Buffer.from(h, 'hex'); return a.length === b.length && timingSafeEqual(a, b); };
const loginResponse = (req, id, extra = {}) => { const h = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); h.append('Set-Cookie', cookie(req, 'rp_uid', sign(id), 60 * 60 * 24 * 365 * 3)); return new Response(JSON.stringify({ ok: true, ...extra }), { status: 200, headers: h }); };
const strip = (u) => { const x = { ...u }; delete x.id; delete x.created; return x; };

on('POST', 'auth/register', async (ctx) => {
  const email = str(ctx.body.email, 254).trim().toLowerCase(), pw = String(ctx.body.password || ''), name = str(ctx.body.name, 40).trim();
  if (!EMAIL_RE.test(email)) fail(400, 'Введите корректную почту');
  if (pw.length < 6) fail(400, 'Пароль — минимум 6 символов');
  if (pw.length > 200) fail(400, 'Слишком длинный пароль');
  const ex = await S.findUserByEmail(email);
  if (ex) fail(409, ex.pw ? 'Эта почта уже зарегистрирована — войдите' : 'Эта почта уже привязана к Google — нажмите «Войти через Google»');
  const cur = strip(ctx.user); let id = ctx.id;
  if (loggedIn(cur)) { id = uid('u_'); await S.putUser(id, { nick: 'user' + randomBytes(2).toString('hex'), age: null, plan: 'free', email, pw: hashPw(pw), name: name || email.split('@')[0] }); }
  else await S.putUser(id, { ...cur, email, pw: hashPw(pw), name: name || (cur.name && cur.name !== 'Гость' ? cur.name : email.split('@')[0]) });
  return loginResponse(ctx.req, id);
});
on('POST', 'auth/login', async (ctx) => {
  const email = str(ctx.body.email, 254).trim().toLowerCase(), pw = String(ctx.body.password || '');
  const ex = await S.findUserByEmail(email);
  if (!ex || !checkPw(pw, ex.pw)) { await new Promise((r) => setTimeout(r, 600)); fail(401, ex && !ex.pw ? 'Этот аккаунт создан через Google — нажмите «Войти через Google»' : 'Неверная почта или пароль'); }
  if (ex.id !== ctx.id && !loggedIn(ctx.user)) await S.moveUserData(ctx.id, ex.id);
  return loginResponse(ctx.req, ex.id);
});

on('POST', 'auth/google', async (ctx) => {
  const g = await verifyGoogle(ctx.body.credential, GOOGLE_ID);
  const cur = { ...ctx.user }; delete cur.id; delete cur.created;
  const existing = (await S.findUserByGoogle(g.sub)) || (g.email ? await S.findUserByEmail(g.email) : null);
  let id = ctx.id;
  if (existing && existing.id !== ctx.id) {
    if (!loggedIn(cur)) await S.moveUserData(ctx.id, existing.id); // истории гостя переходят в аккаунт
    id = existing.id; const e = { ...existing }; delete e.id; delete e.created;
    await S.putUser(id, { ...e, google: g.sub, email: g.email, gname: g.name, picture: g.picture, name: e.name && e.name !== 'Гость' ? e.name : g.name, age: e.age || cur.age || null });
  } else {
    await S.putUser(id, { ...cur, google: g.sub, email: g.email, gname: g.name, picture: g.picture, name: cur.name && cur.name !== 'Гость' ? cur.name : g.name });
  }
  const h = new Headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  h.append('Set-Cookie', cookie(ctx.req, 'rp_uid', sign(id), 60 * 60 * 24 * 365 * 3));
  return new Response(JSON.stringify({ ok: true, admin: ADMIN_EMAILS.includes(g.email) }), { status: 200, headers: h });
});
on('POST', 'auth/logout', async ({ req }) => {
  const h = new Headers({ 'Content-Type': 'application/json; charset=utf-8' });
  h.append('Set-Cookie', cookie(req, 'rp_uid', '', 0)); h.append('Set-Cookie', cookie(req, 'rp_adm', '', 0));
  return new Response('{"ok":true}', { status: 200, headers: h });
});

on('GET', 'me', async ({ id, user, admin }) => {
  const C = await cfg(); const u = await S.getUsage(id, today()); const L = C.limits[user.plan] || C.limits.free;
  return json({ user: { id, nick: user.nick, name: user.name || null, age: user.age, plan: user.plan }, auth: authInfo(user), ownerSet: !!C.ownerSub, isOwner: !!user.google && C.ownerSub === user.google, requireLogin: C.requireLogin !== false, admin, cfg: pubCfg(C), usage: { used: u.msgs, limit: admin || !L.msgs ? null : L.msgs, mem: L.mem, delay: L.delay || 0, cps: L.cps || 0 }, ai: { configured: AI.aiConfigured(), model: AI.MODEL, fallback: AI.FALLBACK || null }, db: !!process.env.DATABASE_URL, adminSetup: !!process.env.ADMIN_PASSWORD });
});
on('PATCH', 'me', async ({ id, user, admin, body }) => {
  const u = { ...user }; delete u.id; delete u.created;
  if (body.nick != null) u.nick = str(body.nick, 24).replace(/[^\p{L}\p{N}_.-]/gu, '') || u.nick;
  if (body.name != null) u.name = str(body.name, 40).trim() || u.name;
  if (admin && PLANS.includes(body.plan)) u.plan = body.plan; // пока оплаты нет — тариф может менять только админ (для проверки)
  if (body.age === 'adult' || body.age === 'teen') { if (!u.age || admin || body.age === 'teen') u.age = body.age; }
  await S.putUser(id, u); const { pw: _pw, ...pub } = u; return json({ ok: true, user: { id, ...pub } });
});
on('POST', 'admin/login', async ({ req, body }) => {
  const pw = process.env.ADMIN_PASSWORD; if (!pw) fail(400, 'На сервере не задан ADMIN_PASSWORD');
  if (GOOGLE_ID) fail(400, 'Войдите через Google и активируйте админ-панель кодом в меню аккаунта');
  const a = createHash('sha256').update(String(body.password || '')).digest(), b = createHash('sha256').update(pw).digest();
  if (!timingSafeEqual(a, b)) { await new Promise((r) => setTimeout(r, 600)); fail(401, 'Неверный пароль'); }
  return json({ ok: true }, 200, { 'Set-Cookie': cookie(req, 'rp_adm', sign(adminTag()), 60 * 60 * 24 * 30) });
});
on('POST', 'admin/claim', async ({ user, body }) => {
  if (!GOOGLE_ID) fail(400, 'Сначала настройте вход через Google (GOOGLE_CLIENT_ID)');
  if (!user.google) fail(401, 'Сначала войдите через Google');
  const pw = process.env.ADMIN_PASSWORD; if (!pw) fail(400, 'На сервере не задан ADMIN_PASSWORD');
  const stored = (await S.getCfg()) || {};
  if (stored.ownerSub && stored.ownerSub !== user.google) fail(403, 'Админ-панель уже активирована другим аккаунтом');
  if (stored.ownerSub === user.google) return json({ ok: true, already: true });
  const a = createHash('sha256').update(String(body.code || '')).digest(), b = createHash('sha256').update(pw).digest();
  if (!timingSafeEqual(a, b)) { await new Promise((r) => setTimeout(r, 800)); fail(401, 'Неверный код'); }
  await S.setCfg({ ...stored, ownerSub: user.google, ownerEmail: user.email, ownerAt: Date.now() });
  return json({ ok: true });
});
on('POST', 'admin/logout', async ({ req }) => json({ ok: true }, 200, { 'Set-Cookie': cookie(req, 'rp_adm', '', 0) }));

on('GET', 'catalog', async ({ user, admin }) => {
  const C = await cfg(); let chars = await S.listChars(admin); let unis = await S.listUnis(admin);
  if (user.age === 'teen' && !admin) chars = chars.filter((c) => !isRomance(c, C));
  return json({ chars, unis, cfg: pubCfg(C) });
});
on('PUT', 'config', async (ctx) => {
  needAdmin(ctx); const C = await cfg(); const b = ctx.body; const n = { ...C };
  if (Array.isArray(b.genres)) { const g = b.genres.map((x) => ({ id: str(x.id, 40) || uid('g_'), name: str(x.name, 40).trim(), rom: !!x.rom })).filter((x) => x.name); if (g.length) n.genres = g; }
  if (b.autoMod != null) n.autoMod = !!b.autoMod;
  if (b.blocked != null) n.blocked = str(b.blocked, 4000);
  if (b.requireLogin != null) n.requireLogin = !!b.requireLogin;
  if (b.memEvery != null) n.memEvery = Math.max(1, Math.min(10, parseInt(b.memEvery) || 2));
  if (b.limits) for (const p of PLANS) if (b.limits[p]) { const x = b.limits[p]; n.limits[p] = { msgs: Math.max(0, parseInt(x.msgs) || 0), mem: Math.max(1, parseInt(x.mem) || 1), delay: Math.max(0, Math.min(25, Number(x.delay) || 0)), cps: Math.max(0, Math.min(2000, parseInt(x.cps) || 0)) }; }
  await S.setCfg(n); return json({ cfg: pubCfg(n) });
});
on('PUT', 'chars/:cid', async (ctx) => {
  needAdmin(ctx); const C = await cfg(); const old = await S.getChar(ctx.p.cid);
  const c = cleanChar({ ...ctx.body }, C, old || { id: ctx.p.cid });
  if (!c.draft && c.public) { const w = modCheck(C, Object.keys(CHAR_TEXT).map((k) => c[k])); if (w) fail(400, `Отклонено автомодерацией: запрещённое слово «${w}»`); }
  await S.putChar(c); return json({ char: await S.getChar(c.id) });
});
on('DELETE', 'chars/:cid', async (ctx) => { needAdmin(ctx); await S.delChar(ctx.p.cid); return json({ ok: true }); });
on('PUT', 'unis/:wid', async (ctx) => {
  needAdmin(ctx); const C = await cfg(); const old = await S.getUni(ctx.p.wid); const u = cleanUni(ctx.body, old || { id: ctx.p.wid });
  if (u.public) { const w = modCheck(C, Object.keys(UNI_TEXT).map((k) => u[k])); if (w) fail(400, `Отклонено автомодерацией: «${w}»`); }
  await S.putUni(u); return json({ uni: await S.getUni(u.id) });
});
on('DELETE', 'unis/:wid', async (ctx) => { needAdmin(ctx); await S.delUni(ctx.p.wid); return json({ ok: true }); });

on('GET', 'personas', async ({ id }) => json({ personas: await S.listPersonas(id) }));
on('PUT', 'personas/:pid', async (ctx) => { await needLogin(ctx); const { id, p, body } = ctx; const pe = cleanPersona(body, p.pid); await S.putPersona(id, pe); return json({ persona: pe }); });
on('DELETE', 'personas/:pid', async ({ id, p }) => { await S.delPersona(id, p.pid); return json({ ok: true }); });

on('GET', 'stories', async ({ id }) => json({ stories: await S.listStories(id) }));
on('POST', 'stories', async (ctx) => {
  await needLogin(ctx); const { id, user, admin, body } = ctx; const C = await cfg(); const c = await S.getChar(str(body.charId, 40));
  if (!c || (!admin && (!c.public || c.draft || c.status !== 'ok'))) fail(404, 'Персонаж не найден');
  const teen = user.age === 'teen';
  if (teen && isRomance(c, C)) fail(403, 'Этот персонаж недоступен для вашей возрастной категории');
  const rom = romIds(C);
  const st = { id: uid('s_'), userId: id, charId: c.id, created: Date.now(), updated: Date.now(), personaId: ['main', 'none'].includes(body.personaId) ? body.personaId : str(body.personaId, 40), universeId: str(body.universeId, 40) || c.universeId || '', rel: { fr: 8, sym: 5, tr: 8, love: 0, rom: 0, cl: 4 }, summary: '', turns: 0 };
  for (const [k, n] of Object.entries(STORY_TEXT)) st[k] = str(body[k], n).trim();
  st.title = st.title || 'История с ' + c.name; st.scenario = st.scenario || c.scenario || '';
  st.genres = (Array.isArray(body.genres) && body.genres.length ? body.genres : c.genres).map(String).filter((g) => C.genres.some((x) => x.id === g) && !(teen && rom.has(g))).slice(0, 6);
  if (st.personaId !== 'main' && st.personaId !== 'none' && !(await S.getPersona(id, st.personaId))) st.personaId = 'none';
  await S.putStory(st);
  const persona = await S.getPersona(id, st.personaId);
  const un = userNameOf(st, persona, user);
  const g = { id: uid('m_'), role: 'a', text: fill(c.greeting || `*${c.name} замечает вас.*`, c.name, un), t: Date.now() };
  await S.addMsg(st.id, g); await S.incChats(c.id);
  return json({ story: { ...st, msgs: [g], mem: [] } });
});
const ownStory = async (ctx) => { const st = await S.getStory(ctx.id, ctx.p.sid); if (!st) fail(404, 'История не найдена'); return st; };
on('GET', 'stories/:sid', async (ctx) => { const st = await ownStory(ctx); return json({ story: { ...st, msgs: await S.listMsgs(st.id), mem: await S.listMem(st.id) } }); });
on('PATCH', 'stories/:sid', async (ctx) => { const st = await ownStory(ctx); for (const [k, n] of Object.entries(STORY_TEXT)) if (ctx.body[k] != null) st[k] = str(ctx.body[k], n); st.updated = Date.now(); await S.putStory(st); return json({ story: st }); });
on('DELETE', 'stories/:sid', async (ctx) => { await S.delStory(ctx.id, ctx.p.sid); return json({ ok: true }); });

const ownMsg = async (ctx) => { const m = await S.getMsg(ctx.p.mid); if (!m || !(await S.getStory(ctx.id, m.storyId))) fail(404, 'Сообщение не найдено'); return m; };
on('PATCH', 'messages/:mid', async (ctx) => { const m = await ownMsg(ctx); const t = str(ctx.body.text, 8000).trim(); if (!t) fail(400, 'Пустое сообщение'); await S.setMsg(m.id, t, true); return json({ ok: true }); });
on('DELETE', 'messages/:mid', async (ctx) => { const m = await ownMsg(ctx); await S.delMsg(m.id); return json({ ok: true }); });

on('POST', 'stories/:sid/memory', async (ctx) => {
  const st = await ownStory(ctx); const C = await cfg(); const L = C.limits[ctx.user.plan] || C.limits.free; const mem = await S.listMem(st.id);
  if (mem.length >= L.mem && !ctx.admin) fail(400, 'Достигнут лимит памяти тарифа');
  const m = { id: uid('k_'), type: MEMT[ctx.body.type] ? ctx.body.type : 'fact', text: str(ctx.body.text, 300).trim(), t: Date.now() }; if (!m.text) fail(400, 'Пустой текст');
  await S.addMem(st.id, m); return json({ mem: m });
});
const ownMem = async (ctx) => { const m = await S.getMem(ctx.p.kid); if (!m || !(await S.getStory(ctx.id, m.storyId))) fail(404, 'Запись не найдена'); return m; };
on('PATCH', 'memory/:kid', async (ctx) => { const m = await ownMem(ctx); await S.setMem(m.id, MEMT[ctx.body.type] ? ctx.body.type : 'fact', str(ctx.body.text, 300).trim()); return json({ ok: true }); });
on('DELETE', 'memory/:kid', async (ctx) => { const m = await ownMem(ctx); await S.delMem(m.id); return json({ ok: true }); });
on('DELETE', 'stories/:sid/memory', async (ctx) => { const st = await ownStory(ctx); await S.clearMem(st.id); st.summary = ''; await S.putStory(st); return json({ ok: true }); });

// --- ответ персонажа (потоком) ---
on('POST', 'stories/:sid/reply', async (ctx) => {
  await needLogin(ctx); const { id, user, admin, body, req } = ctx; const st = await ownStory(ctx); const C = await cfg();
  const c = await S.getChar(st.charId); if (!c) fail(404, 'Персонаж этой истории удалён');
  const teen = user.age === 'teen'; const L = C.limits[user.plan] || C.limits.free; const day = today();
  if (!admin && L.msgs > 0) { const u = await S.getUsage(id, day); if (u.msgs >= L.msgs) fail(429, `Дневной лимит ответов исчерпан (${L.msgs}). Он обновится завтра.`); }
  const mode = ['new', 'regen', 'continue'].includes(body.mode) ? body.mode : 'new';
  let msgs = await S.listMsgs(st.id, 60); let userMsgId = '', target = null;
  if (mode === 'new') {
    const text = str(body.text, 4000).trim(); if (!text) fail(400, 'Пустое сообщение');
    const m = { id: uid('m_'), role: 'u', text, t: Date.now() }; await S.addMsg(st.id, m); msgs.push(m); userMsgId = m.id;
  } else if (mode === 'regen') {
    const l = msgs[msgs.length - 1]; if (l && l.role === 'a' && msgs.length > 1) { await S.delMsg(l.id); msgs.pop(); }
  } else { target = msgs[msgs.length - 1]; if (!target || target.role !== 'a') fail(400, 'Нечего продолжать'); }
  const persona = await S.getPersona(id, st.personaId); const uni = st.universeId ? await S.getUni(st.universeId) : null; const mem = await S.listMem(st.id);
  const un = userNameOf(st, persona, user); const len = ['short', 'medium', 'long'].includes(body.len) ? body.len : 'medium';
  const genres = Object.fromEntries(C.genres.map((g) => [g.id, g.name]));
  const system = systemPrompt({ c, st, persona, user, uni, mem, teen, len, genres });
  const reminder = mode === 'continue'
    ? `[Продолжи свой последний ответ от лица ${c.name} ровно с того места, где он оборвался. Не повторяй уже написанное — выведи только продолжение.]`
    : `[Ответь как ${c.name}: оставайся в образе, соблюдай анкету и манеру речи. Пиши только за ${c.name}, не за ${un}.]`;
  const messages = chatMessages(system, msgs, reminder);
  const aiId = target ? target.id : uid('m_'); const enc = new TextEncoder();
  const promptChars = messages.reduce((a, m) => a + m.content.length, 0);
  // Скорость ответа зависит от тарифа: задержка «обдумывания» и темп печати. Генерация у NVIDIA идёт сразу,
  // а клиенту текст отдаётся по тарифному темпу. Укладываемся в ~50 с, чтобы не упереться в лимит функции.
  const delayMs = Math.round(Math.min(25, L.delay || 0) * 1000), cps = L.cps || 0, paced = delayMs > 0 || cps > 0;
  const stream = new ReadableStream({
    async start(ctrl) {
      let full = '', buf = '', out = 0, done = false; const t0 = Date.now(), deadline = t0 + 50000;
      const send = (t) => { if (t) ctrl.enqueue(enc.encode(t)); };
      send('\u0001'); // первый байт сразу — чтобы заголовки (задержка тарифа) дошли до клиента без ожидания
      const pump = paced ? (async () => {
        await sleep(delayMs);
        while (!done || out < buf.length) {
          const left = buf.length - out;
          if (left > 0) {
            let n = left;
            if (cps > 0) { const need = done ? left / Math.max(1, (deadline - Date.now()) / 1000) : 0; n = Math.max(1, Math.round(Math.max(cps, need) * 0.05)); n = Math.min(n, left); }
            const code = buf.charCodeAt(out + n - 1); if (code >= 0xd800 && code <= 0xdbff && out + n < buf.length) n++;
            send(buf.slice(out, out + n)); out += n;
          }
          await sleep(50);
        }
      })() : null;
      let err = '';
      try { full = await AI.streamText(messages, { max: len === 'long' ? 1000 : len === 'short' ? 380 : 650, temp: 0.85, stop: [`\n${un}:`, `\n**${un}`], signal: req.signal }, (d) => { if (paced) buf += d; else send(d); }); }
      catch (e) { err = e.message || 'Ошибка генерации'; }
      done = true; if (pump) await pump;
      if (err) send('\u0000ERR:' + err);
      try {
        if (full) {
          if (target) await S.setMsg(target.id, (target.text + ' ' + full).trim(), false);
          else await S.addMsg(st.id, { id: aiId, role: 'a', text: full, t: Date.now() });
          st.turns = (st.turns || 0) + 1; st.updated = Date.now(); await S.putStory(st);
          await S.addUsage(id, day, 1, Math.round((promptChars + full.length) / 3.5));
        }
      } catch (e) { send('\u0000ERR:Ответ получен, но не сохранился: ' + e.message); }
      ctrl.close();
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', 'X-User-Msg': userMsgId, 'X-AI-Msg': aiId, 'X-Turns': String((st.turns || 0) + 1), 'X-Mem-Every': String(C.memEvery || 2), 'X-Delay': String(delayMs / 1000), 'X-Plan': user.plan || 'free' } });
});

// --- обновление долговременной памяти и отношений ---
on('POST', 'stories/:sid/memory/refresh', async (ctx) => {
  const st = await ownStory(ctx); const c = await S.getChar(st.charId); if (!c) fail(404, 'Персонаж удалён');
  const C = await cfg(); const L = C.limits[ctx.user.plan] || C.limits.free; const teen = ctx.user.age === 'teen';
  const persona = await S.getPersona(ctx.id, st.personaId); const un = userNameOf(st, persona, ctx.user);
  const mem = await S.listMem(st.id); const msgs = await S.listMsgs(st.id, 10);
  const prompt = `Ты — модуль долговременной памяти ролевой истории «${st.title}» между ${c.name} и ${un}. Проанализируй последние сообщения и текущую память.
Текущая память: ${JSON.stringify(mem.map((m) => ({ id: m.id, type: m.type, text: m.text })))}
Текущее краткое содержание: ${st.summary || '—'}
Текущие отношения (0–100): ${JSON.stringify(st.rel)}
Последние сообщения:
${msgs.map((m) => `${m.role === 'u' ? un : c.name}: ${m.text}`).join('\n')}

Верни ТОЛЬКО JSON без пояснений: {"add":[{"type":"event|person|place|agreement|fact|relation|situation|plot","text":"короткий факт по-русски"}],"remove":["id устаревших записей"],"summary":"обновлённое краткое содержание сюжета, 2–4 предложения","delta":{"fr":0,"sym":0,"tr":0,"love":0,"rom":0,"cl":0}}
Добавляй только новые важные факты (имена, события, договорённости, места, изменения сюжета, текущую ситуацию), не дублируй существующие. delta — целые числа от -6 до 6, изменения постепенные и обоснованные событиями.${teen ? ' love и rom всегда 0.' : ''}`;
  const r = await AI.completeJSON([{ role: 'user', content: prompt }], { model: AI.FAST, max: 900, temp: 0.3 });
  const known = new Set(mem.map((m) => m.id));
  for (const rid of Array.isArray(r.remove) ? r.remove : []) if (known.has(rid)) await S.delMem(rid);
  for (const a of (Array.isArray(r.add) ? r.add : []).slice(0, 6)) if (a && a.text) await S.addMem(st.id, { id: uid('k_'), type: MEMT[a.type] ? a.type : 'fact', text: str(a.text, 300), t: Date.now() });
  let cur = await S.listMem(st.id);
  if (cur.length > L.mem && !ctx.admin) { for (const m of cur.slice(0, cur.length - L.mem)) await S.delMem(m.id); cur = cur.slice(-L.mem); }
  if (r.summary) st.summary = str(r.summary, 2000);
  const d = r.delta || {}; st.rel = { ...st.rel };
  for (const [k, , rom] of REL) { let v = Math.max(-6, Math.min(6, Math.round(+d[k] || 0))); if (rom && teen) v = 0; st.rel[k] = Math.max(0, Math.min(100, (st.rel[k] || 0) + v)); }
  await S.putStory(st);
  await S.addUsage(ctx.id, today(), 0, Math.round(prompt.length / 3.5));
  return json({ mem: cur, summary: st.summary, rel: st.rel, stage: stage(st.rel, teen) });
});

// --- AI Creator (админ) ---
const SAFE_GEN = 'Без откровенного сексуального контента. Персонажи романтических жанров — только 18+.';
on('POST', 'ai/character', async (ctx) => {
  needAdmin(ctx); const C = await cfg(); const idea = str(ctx.body.idea, 2000).trim(); if (!idea) fail(400, 'Опишите идею');
  const r = await AI.completeJSON([{ role: 'user', content: `Создай персонажа для ролевой платформы интерактивных историй по идее: «${idea}». ${SAFE_GEN}
Верни ТОЛЬКО JSON с ключами: name, age (целое число; если есть романтика — не меньше 18), gender, pronouns, tagline (до 120 символов), looks, personality, bio, interests, speech, behavior, relations, greeting (первое сообщение персонажа, действия в *звёздочках*, обращается к {{user}}), scenario (используй {{char}} и {{user}}), examples (2–3 строки диалога вида "{{user}}: …\\n{{char}}: …"), genres (массив из id: ${C.genres.map((g) => `${g.id} (${g.name})`).join(', ')}), tags (3–6 коротких тегов), rating (одно из: ${RATINGS.join(', ')}). Все тексты — живые, конкретные, по-русски, каждое поле 1–4 предложения.` }], { max: 1800 });
  return json({ char: r });
});
on('POST', 'ai/field', async (ctx) => {
  needAdmin(ctx); const b = ctx.body; const label = str(b.label, 60); const ch = b.char || {};
  const t = await AI.complete([{ role: 'user', content: `Перепиши поле «${label}» анкеты персонажа ролевой платформы, сохранив согласованность с остальной анкетой. ${SAFE_GEN}\nАнкета:\n${Object.entries(CHAR_TEXT).map(([k]) => (ch[k] && k !== b.key ? `${k}: ${str(ch[k], 800)}` : '')).filter(Boolean).join('\n')}\nТекущее значение: ${str(ch[b.key], 1500) || '—'}\nВыведи только новый текст поля по-русски, 1–4 предложения${b.key === 'greeting' ? ', действия в *звёздочках*' : ''}. Без кавычек и пояснений.` }], { max: 500, temp: 0.9 });
  return json({ text: t.replace(/^["«]|["»]$/g, '') });
});
on('POST', 'ai/universe', async (ctx) => {
  needAdmin(ctx); const u = ctx.body.uni || {};
  const r = await AI.completeJSON([{ role: 'user', content: `Дополни вымышленную вселенную для ролевых историй. Сохрани то, что уже написано, и заполни пустые поля. ${SAFE_GEN}\nТекущие поля: ${JSON.stringify(Object.fromEntries(Object.keys(UNI_TEXT).map((k) => [k, str(u[k], 800)])))}\nВерни ТОЛЬКО JSON с ключами ${Object.keys(UNI_TEXT).join(', ')} — по-русски, каждое 1–4 предложения.` }], { max: 1800 });
  return json({ uni: r });
});

// --- жалобы и статистика ---
on('POST', 'reports', async ({ id, body }) => { await S.addReport(id, { id: uid('r_'), kind: body.kind === 'universe' ? 'universe' : 'character', target: str(body.id, 40), reason: str(body.reason, 100), text: str(body.text, 500) }); return json({ ok: true }); });
on('GET', 'admin/reports', async (ctx) => { needAdmin(ctx); return json({ reports: await S.listReports() }); });
on('PATCH', 'admin/reports/:rid', async (ctx) => { needAdmin(ctx); await S.setReport(ctx.p.rid, ctx.body.status === 'hidden' ? 'hidden' : 'dismissed'); return json({ ok: true }); });
on('GET', 'admin/stats', async (ctx) => { needAdmin(ctx); return json({ stats: await S.stats(), ai: { configured: AI.aiConfigured(), model: AI.MODEL, fallback: AI.FALLBACK || null, fast: AI.FAST }, db: !!process.env.DATABASE_URL }); });

// ---------- вход ----------
async function handle(req) {
  const url = new URL(req.url);
  const path = (url.searchParams.get('p') ?? url.pathname.replace(/^\/api\/?/, '')).replace(/^\/+|\/+$/g, '');
  const r = routes.find((x) => x.method === req.method && x.re.test(path));
  if (!r) return json({ error: 'Не найдено' }, 404);
  await loadStore(); await S.ensure();
  const ses = await session(req);
  const ctx = { ...ses, req, p: path.match(r.re).groups || {}, body: req.method === 'GET' || req.method === 'DELETE' ? {} : await readJson(req) };
  let res;
  try { res = await r.fn(ctx); }
  catch (e) { res = json({ error: e.message || 'Ошибка сервера' }, e.status || 500); if (!(e instanceof HttpError) && !(e instanceof AI.AiError)) console.error(e); }
  if (ses.set.length && !(res.headers.get('set-cookie') || '').includes('rp_uid=')) { const h = new Headers(res.headers); for (const c of ses.set) h.append('Set-Cookie', c); res = new Response(res.body, { status: res.status, headers: h }); }
  return res;
}

export default {
  async fetch(req) {
    try { return await handle(req); }
    catch (e) { console.error(e); return json({ error: 'Ошибка сервера: ' + (e.message || e) }, 500); }
  },
};
