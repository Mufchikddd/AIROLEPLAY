// Единая серверная функция AI Roleplay. Все запросы /api/* попадают сюда (см. vercel.json).
import { createHmac, randomBytes, timingSafeEqual, createHash, scryptSync } from 'node:crypto';
import * as AI from '../lib/ai.js';
import { verifyGoogle } from '../lib/google.js';
import { generateImage, imageModel, ImageError, describeImage, visionInfo } from '../lib/image.js';
import { systemPrompt, chatMessages, userNameOf, fill, MEMT, REL, stage, MAX_TOKENS } from '../lib/prompt.js';

let S = null; // хранилище загружается при первом запросе
const loadStore = async () => (S ||= process.env.DATABASE_URL ? await import('../lib/store-pg.js') : await import('../lib/store-mem.js'));

// Если SESSION_SECRET не задан, известная строка по умолчанию позволила бы подделать cookie любого пользователя.
// Поэтому без SESSION_SECRET секрет выводится из других серверных секретов (их нет в браузере).
const SECRET = process.env.SESSION_SECRET || (() => {
  const seed = [process.env.ADMIN_PASSWORD, process.env.NVIDIA_API_KEY, process.env.DATABASE_URL].filter(Boolean).join('|');
  if (process.env.VERCEL) console.warn('SESSION_SECRET не задан — добавьте его в Vercel → Environment Variables');
  return seed ? createHash('sha256').update('rp-session|' + seed).digest('hex') : 'dev-only-secret-change-me';
})();
const GOOGLE_ID = process.env.GOOGLE_CLIENT_ID || '';
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const DEF_CFG = {
  genres: [{ id: 'Romance', name: 'Романтика', rom: true }, { id: 'Fantasy', name: 'Фэнтези' }, { id: 'Mystery', name: 'Мистика' }, { id: 'Detective', name: 'Детектив' }],
  autoMod: true, blocked: '', allowSubs: true, memEvery: 2, requireLogin: true, freePlans: true, aiSlots: 8,
  // Снимки сцен: chance — вероятность после ответа, gap — минимум ответов между авто-снимками, day — лимит в день по тарифу
  scenes: { free: false, chance: 0.35, gap: 3, day: { free: 10, premium: 40, creator: 100 } },
  // msgs: ответов в день (0 = без лимита); delay: секунд «обдумывания»; cps: скорость печати, символов в секунду (0 = мгновенно)
  limits: { free: { msgs: 0, mem: 20, delay: 6, cps: 40 }, premium: { msgs: 0, mem: 80, delay: 0, cps: 0 }, creator: { msgs: 0, mem: 150, delay: 0, cps: 0 } },
};
const RATINGS = ['Все возрасты', '13+', '16+', '18+'];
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
async function cfg() { const c0 = await S.getCfg(); const c = c0 && c0.subsSet !== 1 ? { ...c0, allowSubs: true } : c0; return { ...DEF_CFG, ...(c || {}), limits: Object.fromEntries(PLANS.map((p) => [p, { ...DEF_CFG.limits[p], ...(c?.limits?.[p] || {}) }])) }; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const romIds = (C) => new Set(C.genres.filter((g) => g.rom).map((g) => g.id));
const romGenre = (c, C) => (c.genres || []).some((g) => romIds(C).has(g));
// Флирт: явный флаг автора; у старых персонажей (без флага) — по романтическому жанру.
const flirtOf = (c, C) => !!c.flirt || romGenre(c, C) || !!c.nsfw;
const isRomance = (c, C) => romGenre(c, C) || flirtOf(c, C) || c.rating === '16+' || c.rating === '18+';
const adultOnly = (c) => !!c.nsfw || c.rating === '18+';
// Школа: романтика, флирт и 18+ запрещены, если персонаж или сцена связаны со школой (университет и колледж — можно).
const SCHOOL_RE = /школ(?!а\s+(танц|йог|магии\s+для\s+взросл))|старшекласс|лицеист|гимназист|(^|[^0-9])([1-9]|1[01])\s*-?\s*(й|го|м|ом)?\s*класс[аеу]?([^а-яё]|$)|школота|middle\s*school|high\s*school|highschool|school\s*girl|schoolgirl|school\s*boy|schoolboy|junior\s*high|\bk-?12\b|несовершеннолет|подрост|тинейдж|малолет/i;
const schoolText = (o, keys) => keys.map((k) => (Array.isArray(o[k]) ? o[k].join(' ') : o[k] || '')).join(' ');
const SCHOOL_MSG = 'Романтика, флирт и 18+ доступны только для героев от 18 лет, которые учатся в университете или колледже. Упоминания школы, учеников и подростков для таких персонажей запрещены.';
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
  const img = (v, max = 720000) => (typeof v === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(v) && v.length < max ? v : '');
  c.img = img(b.img); c.thumb = c.img ? img(b.thumb, 220000) : ''; // thumb — уменьшенная копия для карточек каталога
  c.gallery = (Array.isArray(b.gallery) ? b.gallery : []).map((v) => img(v)).filter(Boolean).slice(0, 3);
  c.public = b.public !== false; c.draft = !!b.draft; c.status = b.status === 'hidden' ? 'hidden' : 'ok';
  if (old) { c.chats = old.chats; c.created = old.created; c.likes = old.likes || 0; }
  if (!c.name) fail(400, 'Укажите имя персонажа');
  if (!c.genres.length) fail(400, 'Выберите хотя бы один жанр');
  // Контент 18+: флаги задаёт автор персонажа
  c.flirt = !!b.flirt || romGenre(c, C); c.nsfw = !!b.nsfw;
  c.artStyle = ['real', 'anime', 'art'].includes(b.artStyle) ? b.artStyle : old?.artStyle || '';
  c.sceneStyle = ['real', 'anime', 'art'].includes(b.sceneStyle) ? b.sceneStyle : ''; // '' — автоматически по аватарке // романтический жанр = флирт включён
  if (c.nsfw) { c.flirt = true; c.rating = '18+'; }
  if (isRomance(c, C)) {
    if (c.age < 18) fail(400, 'Романтика, флирт и рейтинги 16+/18+ доступны только для персонажей от 18 лет');
    if (SCHOOL_RE.test(schoolText(c, [...Object.keys(CHAR_TEXT), 'tags']))) fail(400, SCHOOL_MSG);
    if (c.rating === 'Все возрасты' || c.rating === '13+') c.rating = '16+';
  }
  return c;
}
function cleanUni(b, old) {
  const u = { id: old?.id || uid('w_') };
  for (const [k, n] of Object.entries(UNI_TEXT)) u[k] = str(b[k], n).trim();
  u.hue = Math.round(Number(b.hue) || 0) % 360;
  u.img = typeof b.img === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(b.img) && b.img.length < 900000 ? b.img : '';
  u.public = b.public !== false; u.status = b.status === 'hidden' ? 'hidden' : 'ok';
  if (old) u.created = old.created;
  if (!u.name) fail(400, 'Укажите название вселенной');
  return u;
}
const cleanPersona = (b, id) => { const p = { id }; for (const k of PERSONA_KEYS) p[k] = str(b[k], k === 'bio' || k === 'backstory' ? 2000 : 600).trim(); p.hue = Math.round(Number(b.hue) || 0) % 360; p.img = typeof b.img === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(b.img) && b.img.length < 400000 ? b.img : ''; if (!p.name) fail(400, 'Укажите имя образа'); return p; };
const STORY_TEXT = { title: 120, scenario: 2000, place: 300, mood: 300, backstory: 2000, rules: 1500, summary: 2000 };

// ---------- очередь к ИИ ----------
// Одновременно к NVIDIA идёт не больше aiSlots запросов (Админ-панель → Лимиты). Остальные ждут;
// порядок: Creator → Premium → Free, а ожидание постепенно повышает приоритет (бесплатные не застревают).
const PRIO = { free: 1, premium: 2, creator: 3 };
const prioOf = (ctx) => (ctx.admin ? 4 : PRIO[ctx.user.plan] || 1);
const QUEUE_WAIT = 25000;
const BUSY_MSG = 'Сейчас наплыв людей — сервер не успел взяться за ответ. Попробуйте ещё раз через минуту.';
async function takeSlot(ctx, { prio = prioOf(ctx), maxWait = QUEUE_WAIT, onWait, signal } = {}) {
  const C = await cfg(); const slots = Math.max(1, C.aiSlots || 8);
  const id = uid('q_'); await S.qJoin(id, prio); const t0 = Date.now(); let told = false;
  try {
    for (;;) {
      if (await S.qAdmit(id, slots)) break;
      if (!told) { told = true; onWait?.(); }
      if (Date.now() - t0 > maxWait || signal?.aborted) { await S.qLeave(id); return null; }
      await sleep(600 + Math.random() * 300); await S.qBeat(id);
    }
  } catch (e) { await S.qLeave(id).catch(() => {}); throw e; }
  const beat = setInterval(() => S.qBeat(id).catch(() => {}), 5000);
  return { waited: Date.now() - t0, queued: told, release: () => { clearInterval(beat); return S.qLeave(id).catch(() => {}); } };
}

// ---------- старт истории ----------
// Отношения в начале: незнакомцы — по нулям. Если сюжет говорит, что вы давно дружите или вместе, — стартуем с этого.
function startRel(st, c, C, teen) {
  const t = [st.scenario, st.backstory, st.title].join(' ').toLowerCase();
  const r = { fr: 0, sym: 0, tr: 0, love: 0, rom: 0, cl: 0 };
  if (/дружат|друзья|друг детства|подруг|лучш(ий|ая|ие) друг|давно знаком|много лет|с детства|однокурсник|коллег|сосед/.test(t)) Object.assign(r, { fr: 45, sym: 25, tr: 40, cl: 30 });
  if (!teen && flirtOf(c, C) && /встречаются|пара |парой|в отношениях|супруг|жена|муж |помолвлен|бывш(ий|ая)/.test(t + ' ')) Object.assign(r, { fr: 50, sym: 60, tr: 50, love: 55, rom: 45, cl: 50 });
  if (/враг|соперник|ненавид|конкурент/.test(t)) Object.assign(r, { fr: 0, sym: 0, tr: 0, cl: 0 });
  return r;
}
// Имя собеседника в приветствии ставим в правильный падеж («смотрит на Еву Волкову», а не «на Ева Волкова»).
async function personalGreeting(raw, charName, un) {
  const text = fill(raw, charName, '{{user}}');
  if (!/\{\{user\}\}/i.test(text) || !AI.aiConfigured()) return fill(text, charName, un);
  const plain = fill(text, charName, un);
  const ask = AI.complete([{ role: 'user', content: `Ниже — первое сообщение персонажа ролевой истории. Замени каждый {{user}} на имя «${un}», поставив имя (и фамилию, если есть) в правильный падеж по правилам русского языка. Больше ничего не меняй: ни слова, ни знаки, ни *звёздочки*. Выведи только готовый текст.\n\n${text}` }], { max: Math.min(900, 80 + Math.ceil(text.length / 2)), temp: 0.1 }).catch(() => '');
  const out = String((await Promise.race([ask, sleep(8000).then(() => '')])) || '').trim().replace(/^["«]|["»]$/g, '');
  // Проверяем, что модель не переписала текст: длина близка к исходной, имя (корень) на месте, заготовок не осталось.
  const root = un.trim().split(/\s+/)[0].slice(0, Math.max(2, un.trim().split(/\s+/)[0].length - 2)).toLowerCase();
  const ok = out && !/\{\{/.test(out) && out.length > plain.length * 0.75 && out.length < plain.length * 1.35 && (!root || out.toLowerCase().includes(root));
  return ok ? out : plain;
}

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
// Уникальные имена: имя и @ник у зарегистрированных аккаунтов не повторяются (без учёта регистра).
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.-]{1,22}[\p{L}\p{N}]$/u;
const toNick = (s) => String(s || '').trim().replace(/\s+/g, '_').replace(/[^\p{L}\p{N}_.-]/gu, '').slice(0, 24);
const handleTaken = async (v, selfId) => { if (!v) return false; const u = await S.findAccountByHandle(String(v).trim().toLowerCase()); return !!u && u.id !== selfId; };
async function freeHandle(base, selfId, nick = false) { base = (nick ? toNick(base) : String(base || '').trim().slice(0, 20)) || 'user'; if (!(await handleTaken(base, selfId))) return base; for (let i = 0; i < 30; i++) { const v = base.slice(0, 19) + (nick ? '' : ' ') + Math.floor(100 + Math.random() * 9900); if (!(await handleTaken(v, selfId))) return v; } return base + randomBytes(3).toString('hex'); }
const RESERVED = new Set(['гость', 'guest', 'admin', 'админ', 'администратор', 'airoleplay', 'ai roleplay', 'moderator', 'модератор', 'support', 'поддержка']);
const checkName = (n) => { if (!NAME_RE.test(n)) fail(400, 'Имя: 3–24 символа — буквы, цифры, пробел, _ . -'); if (RESERVED.has(n.toLowerCase())) fail(400, 'Это имя зарезервировано — выберите другое'); };

on('POST', 'auth/register', async (ctx) => {
  const email = str(ctx.body.email, 254).trim().toLowerCase(), pw = String(ctx.body.password || ''), name = str(ctx.body.name, 40).trim().replace(/\s+/g, ' ');
  checkName(name);
  if (!EMAIL_RE.test(email)) fail(400, 'Введите корректную почту');
  if (pw.length < 6) fail(400, 'Пароль — минимум 6 символов');
  if (pw.length > 200) fail(400, 'Слишком длинный пароль');
  const ex = await S.findUserByEmail(email);
  if (ex) fail(409, ex.pw ? 'Эта почта уже зарегистрирована — войдите' : 'Эта почта уже привязана к Google — нажмите «Войти через Google»');
  const cur = strip(ctx.user); const id = loggedIn(cur) ? uid('u_') : ctx.id;
  if ((await handleTaken(name, id)) || (await handleTaken(toNick(name), id))) fail(409, `Имя «${name}» уже занято — выберите другое`);
  const base = loggedIn(cur) ? { age: null, plan: 'free' } : cur;
  await S.putUser(id, { ...base, email, pw: hashPw(pw), name, nick: toNick(name) });
  return loginResponse(ctx.req, id);
});
on('POST', 'auth/login', async (ctx) => {
  const email = str(ctx.body.email, 254).trim().toLowerCase(), pw = String(ctx.body.password || '');
  const ex = await S.findUserByEmail(email);
  if (!ex || !checkPw(pw, ex.pw)) { await new Promise((r) => setTimeout(r, 600)); fail(401, ex && !ex.pw ? 'Этот аккаунт создан через Google — нажмите «Войти через Google»' : 'Неверная почта или пароль'); }
  if (ex.id !== ctx.id && !loggedIn(ctx.user)) await S.moveUserData(ctx.id, ex.id);
  return loginResponse(ctx.req, ex.id);
});

// Восстановление пароля без почтового сервиса.
// 1) Владелец сайта: почта + новый пароль + код восстановления = ADMIN_PASSWORD из Vercel (знает только владелец).
// 2) Любой пользователь: администратор задаёт новый пароль в Админ-панель → Система.
const setPassword = async (email, pw) => {
  email = str(email, 254).trim().toLowerCase(); pw = String(pw || '');
  if (pw.length < 6) fail(400, 'Пароль — минимум 6 символов'); if (pw.length > 200) fail(400, 'Слишком длинный пароль');
  const u = await S.findUserByEmail(email); if (!u) fail(404, 'Аккаунт с такой почтой не найден');
  const { id, created, ...data } = u; await S.putUser(id, { ...data, pw: hashPw(pw) }); return id;
};
const resetTries = new Map(); // ограничение подбора кода: 5 попыток за 15 минут с одного адреса
on('POST', 'auth/reset', async (ctx) => {
  const ip = ctx.req.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'local'; const now = Date.now();
  const t = (resetTries.get(ip) || []).filter((x) => now - x < 15 * 60e3); if (t.length >= 5) fail(429, 'Слишком много попыток. Подождите 15 минут.');
  const code = process.env.ADMIN_PASSWORD; if (!code) fail(400, 'На сервере не задан ADMIN_PASSWORD — восстановление недоступно');
  const a = createHash('sha256').update(String(ctx.body.code || '')).digest(), b = createHash('sha256').update(code).digest();
  if (!timingSafeEqual(a, b)) { t.push(now); resetTries.set(ip, t); await sleep(800); fail(401, 'Неверный код восстановления'); }
  const id = await setPassword(ctx.body.email, ctx.body.password);
  return loginResponse(ctx.req, id);
});
on('POST', 'admin/user-password', async (ctx) => { needAdmin(ctx); await setPassword(ctx.body.email, ctx.body.password); return json({ ok: true }); });
on('POST', 'auth/google', async (ctx) => {
  const g = await verifyGoogle(ctx.body.credential, GOOGLE_ID);
  const cur = { ...ctx.user }; delete cur.id; delete cur.created;
  const existing = (await S.findUserByGoogle(g.sub)) || (g.email ? await S.findUserByEmail(g.email) : null);
  let id = ctx.id;
  if (existing && existing.id !== ctx.id) {
    if (!loggedIn(cur)) await S.moveUserData(ctx.id, existing.id); // истории гостя переходят в аккаунт
    id = existing.id; const e = { ...existing }; delete e.id; delete e.created;
    await S.putUser(id, { ...e, google: g.sub, email: g.email, gname: g.name, picture: g.picture, name: e.name && e.name !== 'Гость' ? e.name : await freeHandle(g.name, id), age: e.age || cur.age || null });
  } else {
    const nm = loggedIn(cur) && cur.name ? cur.name : await freeHandle(g.name || (g.email || '').split('@')[0], id);
    const nk = loggedIn(cur) && cur.nick ? cur.nick : await freeHandle(nm, id, true);
    await S.putUser(id, { ...cur, google: g.sub, email: g.email, gname: g.name, picture: g.picture, name: nm, nick: nk });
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
  return json({ user: { id, nick: user.nick, name: user.name || null, age: user.age, plan: user.plan, bio: user.bio || '', img: user.img || '', favs: user.favs || null, liked: user.liked || [] }, auth: authInfo(user), ownerSet: !!C.ownerSub, isOwner: !!user.google && C.ownerSub === user.google, requireLogin: C.requireLogin !== false, admin, cfg: pubCfg(C), usage: { used: u.msgs, limit: admin || !L.msgs ? null : L.msgs, mem: L.mem, delay: L.delay || 0, cps: L.cps || 0 }, ai: { configured: AI.aiConfigured(), model: admin ? AI.activeModel() : null, fallback: admin ? AI.FALLBACK || null : null }, db: !!process.env.DATABASE_URL, adminSetup: !!process.env.ADMIN_PASSWORD });
});
on('PATCH', 'me', async ({ id, user, admin, body }) => {
  const u = { ...user }; delete u.id; delete u.created;
  if (body.name != null) { const n = str(body.name, 40).trim().replace(/\s+/g, ' '); if (n && n.toLowerCase() !== String(u.name || '').toLowerCase()) { checkName(n); if (await handleTaken(n, id)) fail(409, `Имя «${n}» уже занято — выберите другое`); } if (n) u.name = n; }
  if (body.nick != null) { const k = toNick(body.nick); if (k && k.toLowerCase() !== String(u.nick || '').toLowerCase()) { if (k.length < 3) fail(400, 'Никнейм — минимум 3 символа'); if (await handleTaken(k, id)) fail(409, `Никнейм @${k} уже занят — выберите другой`); } if (k) u.nick = k; }
  if (body.bio != null) u.bio = str(body.bio, 300).trim();
  if (body.img != null) u.img = typeof body.img === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(body.img) && body.img.length < 300000 ? body.img : '';
  if (body.favs && typeof body.favs === 'object') { const ids = (a) => [...new Set((Array.isArray(a) ? a : []).map((x) => str(x, 60)).filter(Boolean))].slice(0, 500); u.favs = { chars: ids(body.favs.chars), universes: ids(body.favs.universes), creators: ids(body.favs.creators), stories: ids(body.favs.stories) }; }
  if (PLANS.includes(body.plan) && body.plan !== u.plan) {
    // Пока оплаты нет: тарифы можно включать бесплатно (выключается в Админ-панель → Лимиты). Админ — всегда.
    if (!admin) { const C = await cfg(); if (C.freePlans === false) fail(403, 'Смена тарифа сейчас недоступна'); if (!loggedIn(u)) fail(401, 'Войдите, чтобы сменить тариф'); }
    u.plan = body.plan;
  } // пока оплаты нет — тариф может менять только админ (для проверки)
  if (body.age === 'adult' || body.age === 'teen') { if (!u.age || admin || body.age === 'teen') u.age = body.age; }
  await S.putUser(id, u); const { pw: _pw, google: _g, ...pub } = u; return json({ ok: true, user: { id, ...pub } });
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

// Что видит пользователь: опубликованное + своё (в любом статусе). Админ видит всё.
const pubItem = (x, id, admin) => { const { owner, ...r } = x; r.mine = !!owner && owner === id; if (admin) r.owner = owner || null; return r; };
on('GET', 'catalog', async ({ id, user, admin }) => {
  const C = await cfg(); let chars = await S.listChars(admin); let unis = await S.listUnis(admin);
  if (!admin && loggedIn(user)) {
    const mc = await S.listCharsBy(id), mu = await S.listUnisBy(id);
    const ci = new Set(chars.map((c) => c.id)), ui = new Set(unis.map((u) => u.id));
    chars = [...mc.filter((c) => !ci.has(c.id)), ...chars]; unis = [...mu.filter((u) => !ui.has(u.id)), ...unis];
  }
  if (user.age === 'teen' && !admin) chars = chars.filter((c) => c.owner === id || !isRomance(c, C));
  if (user.age !== 'adult' && !admin) chars = chars.filter((c) => c.owner === id || !adultOnly(c));
  // Галереи (до 3 изображений base64) в общий каталог не входят — грузятся по запросу персонажа, чтобы каталог был лёгким.
  const lite = (c) => { const { gallery, thumb, ...r } = c; r.gn = Array.isArray(gallery) ? gallery.length : 0; if (thumb) { r.img = thumb; r.lite = true; } else if (r.gn) r.lite = true; r.flirt = flirtOf(c, C); return r; };
  return json({ chars: chars.map((c) => pubItem(lite(c), id, admin)), unis: unis.map((u) => pubItem(u, id, admin)), cfg: pubCfg(C) });
});
on('PUT', 'config', async (ctx) => {
  needAdmin(ctx); const C = await cfg(); const b = ctx.body; const n = { ...C };
  if (Array.isArray(b.genres)) { const g = b.genres.map((x) => ({ id: str(x.id, 40) || uid('g_'), name: str(x.name, 40).trim(), rom: !!x.rom })).filter((x) => x.name); if (g.length) n.genres = g; }
  if (b.autoMod != null) n.autoMod = !!b.autoMod;
  if (b.blocked != null) n.blocked = str(b.blocked, 4000);
  if (b.requireLogin != null) n.requireLogin = !!b.requireLogin;
  if (b.freePlans != null) n.freePlans = !!b.freePlans;
  if (b.scenes && typeof b.scenes === 'object') { const o = { ...DEF_CFG.scenes, ...(C.scenes || {}) }; n.scenes = { free: b.scenes.free != null ? !!b.scenes.free : o.free, chance: b.scenes.chance != null ? Math.max(0, Math.min(1, Number(b.scenes.chance) || 0)) : o.chance, gap: b.scenes.gap != null ? Math.max(1, Math.min(20, parseInt(b.scenes.gap) || 3)) : o.gap, day: o.day }; }
  if (b.aiSlots != null) n.aiSlots = Math.max(1, Math.min(100, parseInt(b.aiSlots) || 8));
  if (b.allowSubs != null) { n.allowSubs = !!b.allowSubs; n.subsSet = 1; }
  if (b.memEvery != null) n.memEvery = Math.max(1, Math.min(10, parseInt(b.memEvery) || 2));
  if (b.limits) for (const p of PLANS) if (b.limits[p]) { const x = b.limits[p]; n.limits[p] = { msgs: Math.max(0, parseInt(x.msgs) || 0), mem: Math.max(1, parseInt(x.mem) || 1), delay: Math.max(0, Math.min(25, Number(x.delay) || 0)), cps: Math.max(0, Math.min(2000, parseInt(x.cps) || 0)) }; }
  await S.setCfg(n); return json({ cfg: pubCfg(n) });
});
// Пользователи предлагают персонажей и вселенные — всё уходит на модерацию, публикует админ.
const authorOf = (u) => ({ nick: u.nick, name: u.name || u.nick });
async function canSubmit(ctx) {
  if (ctx.admin) return;
  if (!loggedIn(ctx.user)) fail(401, 'Войдите или зарегистрируйтесь, чтобы создавать персонажей');
  const C = await cfg(); if (!C.allowSubs) fail(403, 'Приём персонажей от пользователей сейчас закрыт');
}
on('PUT', 'chars/:cid', async (ctx) => {
  await canSubmit(ctx); const { id, admin } = ctx; const C = await cfg(); const old = await S.getChar(ctx.p.cid);
  if (old && !admin && old.owner !== id) fail(403, 'Это не ваш персонаж');
  const c = cleanChar({ ...ctx.body }, C, old || { id: ctx.p.cid });
  if (!c.draft && c.public) { const w = modCheck(C, Object.keys(CHAR_TEXT).map((k) => c[k])); if (w) fail(400, `Отклонено автомодерацией: запрещённое слово «${w}»`); }
  if (admin) { if (old?.owner) { c.owner = old.owner; c.author = old.author; } if (['pending', 'rejected'].includes(ctx.body.status)) c.status = ctx.body.status; if (ctx.body.reason != null) c.reason = str(ctx.body.reason, 300); }
  else {
    if (!old && (await S.listCharsBy(id)).length >= 30) fail(400, 'Не больше 30 персонажей на аккаунт');
    if (!old && (await S.listCharsBy(id)).filter((x) => x.status === 'pending').length >= 5) fail(400, 'Не больше 5 персонажей на модерации одновременно');
    c.owner = id; c.author = authorOf(ctx.user); c.public = true; c.status = c.draft ? 'draft' : 'pending'; c.reason = ''; c.submitted = Date.now();
    if (c.universeId) { const u = await S.getUni(c.universeId); if (!u || (u.owner !== id && u.status !== 'ok')) c.universeId = ''; }
  }
  await S.putChar(c); return json({ char: pubItem(await S.getChar(c.id), id, admin) });
});
on('GET', 'chars/:cid', async (ctx) => {
  const c = await S.getChar(ctx.p.cid);
  if (!c || (!ctx.admin && c.owner !== ctx.id && !(c.public && !c.draft && c.status === 'ok'))) fail(404, 'Персонаж не найден');
  if (adultOnly(c) && ctx.user.age !== 'adult' && !ctx.admin && c.owner !== ctx.id) fail(403, 'Персонаж 18+');
  const { thumb, ...full } = c; full.flirt = flirtOf(c, await cfg());
  return json({ char: pubItem(full, ctx.id, ctx.admin) });
});
// Лайк: один на аккаунт, счётчик хранится у персонажа и виден всем.
on('POST', 'chars/:cid/like', async (ctx) => {
  if (!ctx.admin && !loggedIn(ctx.user)) fail(401, 'Войдите, чтобы ставить лайки');
  const c = await S.getChar(ctx.p.cid); if (!c || (!ctx.admin && c.owner !== ctx.id && !(c.public && !c.draft && c.status === 'ok'))) fail(404, 'Персонаж не найден');
  const u = { ...ctx.user }; delete u.id; delete u.created; const set = new Set(u.liked || []); const want = ctx.body.on == null ? !set.has(c.id) : !!ctx.body.on;
  let d = 0; if (want && !set.has(c.id)) { set.add(c.id); d = 1; } else if (!want && set.has(c.id)) { set.delete(c.id); d = -1; }
  if (d) { u.liked = [...set].slice(-2000); await S.putUser(ctx.id, u); await S.incLikes(c.id, d); }
  return json({ liked: set.has(c.id), likes: Math.max(0, (c.likes || 0) + d) });
});
on('DELETE', 'chars/:cid', async (ctx) => { const c = await S.getChar(ctx.p.cid); if (!ctx.admin && (!c || c.owner !== ctx.id)) fail(403, 'Удалять можно только своих персонажей'); await S.delChar(ctx.p.cid); return json({ ok: true }); });
on('PUT', 'unis/:wid', async (ctx) => {
  await canSubmit(ctx); const { id, admin } = ctx; const C = await cfg(); const old = await S.getUni(ctx.p.wid);
  if (old && !admin && old.owner !== id) fail(403, 'Это не ваша вселенная');
  const u = cleanUni(ctx.body, old || { id: ctx.p.wid });
  if (u.public) { const w = modCheck(C, Object.keys(UNI_TEXT).map((k) => u[k])); if (w) fail(400, `Отклонено автомодерацией: «${w}»`); }
  if (admin) { if (old?.owner) { u.owner = old.owner; u.author = old.author; } if (['pending', 'rejected'].includes(ctx.body.status)) u.status = ctx.body.status; if (ctx.body.reason != null) u.reason = str(ctx.body.reason, 300); }
  else {
    if (!old && (await S.listUnisBy(id)).length >= 10) fail(400, 'Не больше 10 вселенных на аккаунт');
    u.owner = id; u.author = authorOf(ctx.user); u.public = true; u.status = 'pending'; u.reason = ''; u.submitted = Date.now();
  }
  await S.putUni(u); return json({ uni: pubItem(await S.getUni(u.id), id, admin) });
});
on('DELETE', 'unis/:wid', async (ctx) => { const u = await S.getUni(ctx.p.wid); if (!ctx.admin && (!u || u.owner !== ctx.id)) fail(403, 'Удалять можно только свои вселенные'); await S.delUni(ctx.p.wid); return json({ ok: true }); });
// Решение модератора: одобрить или отклонить с причиной (автор увидит её у себя).
on('POST', 'admin/moderate', async (ctx) => {
  needAdmin(ctx); const b = ctx.body; const isU = b.kind === 'universe';
  const x = isU ? await S.getUni(str(b.id, 40)) : await S.getChar(str(b.id, 40)); if (!x) fail(404, 'Не найдено');
  if (b.action === 'approve') { x.status = 'ok'; x.public = true; x.draft = false; x.reason = ''; x.approved = Date.now(); }
  else if (b.action === 'reject') { x.status = 'rejected'; x.reason = str(b.reason, 300).trim() || 'Не соответствует правилам платформы'; }
  else fail(400, 'Неизвестное действие');
  if (isU) await S.putUni(x); else await S.putChar(x);
  return json({ ok: true, item: pubItem(x, ctx.id, true) });
});

on('GET', 'personas', async ({ id }) => json({ personas: await S.listPersonas(id) }));
on('PUT', 'personas/:pid', async (ctx) => { await needLogin(ctx); const { id, p, body } = ctx; const pe = cleanPersona(body, p.pid); await S.putPersona(id, pe); return json({ persona: pe }); });
on('DELETE', 'personas/:pid', async ({ id, p }) => { await S.delPersona(id, p.pid); return json({ ok: true }); });

on('GET', 'stories', async ({ id }) => json({ stories: await S.listStories(id) }));
on('POST', 'stories', async (ctx) => {
  await needLogin(ctx); const { id, user, admin, body } = ctx; const C = await cfg(); const c = await S.getChar(str(body.charId, 40));
  if (!c || (!admin && c.owner !== id && (!c.public || c.draft || c.status !== 'ok'))) fail(404, 'Персонаж не найден');
  const teen = user.age === 'teen';
  if (teen && isRomance(c, C)) fail(403, 'Этот персонаж недоступен для вашей возрастной категории');
  if (adultOnly(c) && user.age !== 'adult' && !admin) fail(403, 'Персонаж 18+. Подтвердите возраст в Настройках, чтобы начать историю.');
  if (isRomance(c, C) && SCHOOL_RE.test(schoolText(body, Object.keys(STORY_TEXT)))) fail(400, 'С этим персонажем сюжет не может происходить в школе или со школьниками. Выберите университет, колледж или другое место.');
  const rom = romIds(C);
  const st = { id: uid('s_'), userId: id, charId: c.id, created: Date.now(), updated: Date.now(), personaId: ['main', 'none'].includes(body.personaId) ? body.personaId : str(body.personaId, 40), universeId: str(body.universeId, 40) || c.universeId || '', rel: { fr: 0, sym: 0, tr: 0, love: 0, rom: 0, cl: 0 }, summary: '', turns: 0 };
  for (const [k, n] of Object.entries(STORY_TEXT)) st[k] = str(body[k], n).trim();
  st.title = st.title || 'История с ' + c.name; st.scenario = st.scenario || c.scenario || '';
  st.genres = (Array.isArray(body.genres) && body.genres.length ? body.genres : c.genres).map(String).filter((g) => C.genres.some((x) => x.id === g) && !(teen && rom.has(g))).slice(0, 6);
  if (st.personaId !== 'main' && st.personaId !== 'none' && !(await S.getPersona(id, st.personaId))) st.personaId = 'none';
  // Вселенная: только опубликованная, своя или (для админа) любая — чужой приватный лор не должен попадать в промпт.
  if (st.universeId) { const w = await S.getUni(st.universeId); if (!w || (!admin && w.owner !== id && !(w.public && w.status === 'ok'))) st.universeId = ''; }
  await S.putStory(st);
  const persona = await S.getPersona(id, st.personaId);
  const un = userNameOf(st, persona, user);
  st.rel = startRel(st, c, C, teen); await S.putStory(st);
  const g = { id: uid('m_'), role: 'a', text: await personalGreeting(c.greeting || `*${c.name} замечает вас.*`, c.name, un), t: Date.now() };
  await S.addMsg(st.id, g); await S.incChats(c.id);
  return json({ story: { ...st, msgs: [g], mem: [] } });
});
const ownStory = async (ctx) => { const st = await S.getStory(ctx.id, ctx.p.sid); if (!st) fail(404, 'История не найдена'); return st; };
on('GET', 'stories/:sid', async (ctx) => { const st = await ownStory(ctx); return json({ story: { ...st, msgs: await S.listMsgs(st.id), mem: await S.listMem(st.id) } }); });
on('PATCH', 'stories/:sid', async (ctx) => { const st = await ownStory(ctx); { const c = await S.getChar(st.charId); if (c && isRomance(c, await cfg()) && SCHOOL_RE.test(schoolText(ctx.body, Object.keys(STORY_TEXT)))) fail(400, 'С этим персонажем сюжет не может происходить в школе или со школьниками.'); } for (const [k, n] of Object.entries(STORY_TEXT)) if (ctx.body[k] != null) st[k] = str(ctx.body[k], n); st.updated = Date.now(); await S.putStory(st); return json({ story: st }); });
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
// Вопросы «какая ты модель / ты ИИ?» — персонаж отвечает в образе (вне роли — только через OOC:).
const IDENTITY_Q = /модел[ьию]|нейросет|нейронк|(^|[^а-яё])ии([^а-яё]|$)|искусственн|(^|[^a-z])ai([^a-z]|$)|(^|[^а-яё])бот(ом|а)?([^а-яё]|$)|chat ?gpt|(^|[^a-z])gpt|llama|nvidia|openai|anthropic|claude|gemini|deepseek|qwen|ассистент|запрограммир|кто тебя (создал|сделал|написал|обучил)|language model|are you (an? )?(ai|bot|model)|what model/i;
const OOC = /^\s*(ooc\s*:|\(\s*вне роли|\(ooc)/i;
const lastUserText = (msgs) => { for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'u') return msgs[i].text; return ''; };
on('POST', 'stories/:sid/reply', async (ctx) => {
  await needLogin(ctx); const { id, user, admin, body, req } = ctx; const st = await ownStory(ctx); const C = await cfg();
  const c = await S.getChar(st.charId); if (!c) fail(404, 'Персонаж этой истории удалён');
  const teen = user.age === 'teen'; const L = C.limits[user.plan] || C.limits.free; const day = today();
  if (adultOnly(c) && user.age !== 'adult' && !admin) fail(403, 'Персонаж 18+. Подтвердите возраст в Настройках.');
  if (!admin && L.msgs > 0) { const u = await S.getUsage(id, day); if (u.msgs >= L.msgs) fail(429, `Дневной лимит ответов исчерпан (${L.msgs}). Он обновится завтра.`); }
  const mode = ['new', 'regen', 'continue'].includes(body.mode) ? body.mode : 'new';
  let msgs = await S.listMsgs(st.id, 60); let userMsgId = '', target = null; const avoid = []; // тексты, которые нельзя повторять
  if (mode === 'new') {
    const text = str(body.text, 4000).trim(); if (!text) fail(400, 'Пустое сообщение');
    const m = { id: uid('m_'), role: 'u', text, t: Date.now() }; await S.addMsg(st.id, m); msgs.push(m); userMsgId = m.id;
  } else if (mode === 'regen') {
    const l = msgs[msgs.length - 1]; if (l && l.role === 'a' && msgs.length > 1) { avoid.push(l.text); await S.delMsg(l.id); msgs.pop(); }
  } else { target = msgs[msgs.length - 1]; if (!target || target.role !== 'a') fail(400, 'Нечего продолжать'); }
  const persona = await S.getPersona(id, st.personaId); const uni = st.universeId ? await S.getUni(st.universeId) : null; const mem = await S.listMem(st.id);
  const un = userNameOf(st, persona, user); const len = ['short', 'medium', 'long'].includes(body.len) ? body.len : 'medium';
  const genres = Object.fromEntries(C.genres.map((g) => [g.id, g.name]));
  // Образ пользователя младше 18 или школьник — романтика и 18+ выключаются для этой истории.
  const minorPersona = !!persona && ((parseInt(persona.age) > 0 && parseInt(persona.age) < 18) || SCHOOL_RE.test(schoolText(persona, ['age', 'short', 'bio', 'backstory', 'occupation', 'other'])));
  const system = systemPrompt({ c, st, persona, user, uni, mem, teen, len, genres, content: { flirt: flirtOf(c, C) && !teen && !minorPersona, nsfw: !!c.nsfw && !teen && !minorPersona && user.age === 'adult' } });
  const reminder = mode === 'continue'
    ? `[Продолжи свой последний ответ от лица ${c.name} ровно с того места, где он оборвался. Не повторяй уже написанное — выведи только продолжение.]`
    : [`[Ответь как ${c.name}: оставайся в образе, соблюдай анкету и манеру речи. Пиши только за ${c.name}, не за ${un}.`,
      'Пиши развёрнуто и живо: действия, мимика, жесты, взгляд, румянец, голос, детали обстановки — и реплики.',
      msgs.some((m) => m.role === 'a') ? 'Вы уже поздоровались — не здоровайся и не представляйся снова, не повторяй прошлые фразы и начала ответов.' : '',
      (() => { const pa = [...msgs].reverse().find((m) => m.role === 'a'); return pa ? `Твой предыдущий ответ начинался так: «${pa.text.replace(/\s+/g, ' ').slice(0, 140)}…» — НЕ повторяй его ни дословно, ни близко к тексту; напиши новый ответ на последнее сообщение собеседника.` : ''; })(),
      IDENTITY_Q.test(lastUserText(msgs)) && !OOC.test(lastUserText(msgs)) ? `Собеседник спрашивает, не программа ли ты. Ты — ${c.name}, живой персонаж: ответь в образе (удивление, шутка, смущение), не называй никаких моделей, компаний и не говори, что ты ИИ или ассистент.` : '',
    ].filter(Boolean).join(' ') + ']';
  const nrm = (t) => String(t || '').toLowerCase().replace(/[^a-zа-яё0-9]+/g, ' ').trim().slice(0, 200);
  const seenA = new Set(); const forPrompt = msgs.filter((m) => { if (m.role !== 'a' || m === target) return true; const k = nrm(m.text); if (k.length > 40 && seenA.has(k)) return false; seenA.add(k); return true; });
  const messages = chatMessages(system, forPrompt, reminder);
  // Защита от повторов: начало нового ответа сравниваем с последними ответами персонажа.
  for (const m of msgs.slice(-8)) if (m.role === 'a') avoid.push(m.text);
  const norm = (t) => String(t || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/g, ' ').trim();
  const avoidN = avoid.map(norm).filter((t) => t.length > 30);
  const isRepeat = (t) => { const n = norm(t); if (n.length < 40) return false; const head = n.slice(0, 120); return avoidN.some((p) => p.includes(head) || (head.length >= 60 && p.startsWith(head.slice(0, 60)))); };
  const aiId = target ? target.id : uid('m_'); const enc = new TextEncoder();
  const promptChars = messages.reduce((a, m) => a + m.content.length, 0);
  // Скорость ответа зависит от тарифа: задержка «обдумывания» и темп печати. Генерация у NVIDIA идёт сразу,
  // а клиенту текст отдаётся по тарифному темпу. Укладываемся в ~50 с, чтобы не упереться в лимит функции.
  const delayMs = Math.round(Math.min(25, L.delay || 0) * 1000), cps = L.cps || 0, paced = delayMs > 0 || cps > 0;
  const stream = new ReadableStream({
    async start(ctrl) {
      let full = '', buf = '', out = 0, done = false, autoScene = false; const deadline = ctx.t0 + 52000;
      const send = (t) => { if (t) ctrl.enqueue(enc.encode(t)); };
      send('\u0001'); // первый байт сразу — чтобы заголовки (задержка тарифа) дошли до клиента без ожидания
      // Очередь: при наплыве ждём свободный слот (\u0002 — «ждём», \u0003 — «взялись за ответ»)
      const slot = await takeSlot(ctx, { onWait: () => send('\u0002'), signal: req.signal }).catch(() => null);
      if (!slot) { send('\u0000ERR:' + BUSY_MSG); ctrl.close(); return; }
      if (slot.queued) send('\u0003');
      const wait = Math.max(0, delayMs - slot.waited); // время в очереди засчитывается в «обдумывание» Free
      const pump = paced ? (async () => {
        await sleep(wait);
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
      const emit = (d) => { if (paced) buf += d; else send(d); };
      try {
        let msgsNow = messages;
        const badModels = [];
        for (let attempt = 0; attempt < 3; attempt++) {
          // первые ~160 символов придерживаем и проверяем на повтор; повтор — тихо отменяем и пишем заново другой моделью.
          // Последняя попытка идёт без проверки — пользователь всегда получает полный ответ, а не обрывок.
          const ab = new AbortController(); const final = attempt === 2; let pending = '', released = final, repeated = false, usedModel = '';
          const text = await AI.streamText(msgsNow, { max: MAX_TOKENS[len] || MAX_TOKENS.medium, temp: attempt ? 1.0 : 0.9, stop: [`\n${un}:`, `\n**${un}`], signal: req.signal ? AbortSignal.any([req.signal, ab.signal]) : ab.signal, deadline: ctx.t0 + 55000, exclude: badModels, onModel: (m) => { usedModel = m; } }, (d) => {
            if (released) return emit(d);
            pending += d;
            if (pending.length >= 160) { if (isRepeat(pending)) { repeated = true; ab.abort(); } else { released = true; emit(pending); } }
          });
          if (req.signal?.aborted) { full = text; break; }
          if (!repeated && !released && isRepeat(text) && attempt < 2) repeated = true;
          if (!repeated) { if (!released) emit(pending || text); full = text; break; }
          if (usedModel) badModels.push(usedModel);
          const last = msgsNow[msgsNow.length - 1];
          msgsNow = [...msgsNow.slice(0, -1), { ...last, content: last.content + `\n[ВАЖНО: ты начал дословно повторять свой прошлый ответ. Не повторяй его. Напиши совершенно НОВЫЙ ответ ${c.name}, который прямо реагирует на последнее сообщение собеседника и двигает сцену дальше.]` }];
        }
      }
      catch (e) { err = e.message || 'Ошибка генерации'; }
      finally { await slot.release(); }
      done = true; if (pump) await pump;
      if (err) send('\u0000ERR:' + err);
      try {
        if (full) {
          if (target) await S.setMsg(target.id, (target.text + ' ' + full).trim(), false);
          else await S.addMsg(st.id, { id: aiId, role: 'a', text: full, t: Date.now() });
          st.turns = (st.turns || 0) + 1; st.updated = Date.now();
          // Иногда (не на каждый ответ) рисуем снимок сцены — для тарифов, где это включено
          const SC = { ...DEF_CFG.scenes, ...(C.scenes || {}) };
          if (sceneAllowed(ctx, C) && c.age >= 18 && !target && st.turns - (st.lastScene ?? -99) >= SC.gap && Math.random() < SC.chance) { st.lastScene = st.turns; autoScene = true; }
          await S.putStory(st);
          await S.addUsage(id, day, 1, Math.round((promptChars + full.length) / 3.5));
        }
      } catch (e) { send('\u0000ERR:Ответ получен, но не сохранился: ' + e.message); }
      if (autoScene) send('\u0004'); // клиент сам запросит снимок сцены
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
Добавляй только новые важные факты (имена, события, договорённости, места, изменения сюжета, текущую ситуацию), не дублируй существующие. delta — целые числа от -6 до 6. Отношения меняются ПОСТОЯННО: обычный дружелюбный разговор — fr +1…+3, tr +1…+2, sym 0…+2, cl 0…+1; тёплый, откровенный или весёлый момент — больше; комплименты и флирт — sym и love +1…+3; грубость, ложь, конфликт — отрицательные значения. 0 по всем — только если в сообщениях вообще ничего не произошло.${teen ? ' love и rom всегда 0.' : ''}`;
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
}, { slot: 'bg' });

// --- AI Creator (админ) ---
const SAFE_GEN = 'В анкете — без откровенных сексуальных описаний. Персонажи с романтикой или флиртом — только взрослые от 18 лет. Если такой персонаж учится — только в университете или колледже (студент/студентка), никогда не в школе: никаких школьников, классов, учителей-и-учеников и подростков.';
on('POST', 'ai/character', async (ctx) => {
  await canSubmit(ctx); const C = await cfg(); const idea = str(ctx.body.idea, 2000).trim(); if (!idea) fail(400, 'Опишите идею');
  const flirt = !!ctx.body.flirt || !!ctx.body.nsfw, nsfw = !!ctx.body.nsfw;
  if (flirt && SCHOOL_RE.test(idea)) fail(400, SCHOOL_MSG);
  const extra = nsfw ? ' Автор включил для персонажа флирт и откровенные сцены 18+: сделай его взрослым (18+), чувственным и открытым к романтике; в самой анкете откровенных подробностей не пиши.' : flirt ? ' Автор включил флирт: персонаж взрослый (18+), склонный к флирту и романтике.' : '';
  const r = await AI.completeJSON([{ role: 'user', content: `Создай персонажа для ролевой платформы интерактивных историй по идее: «${idea}». ${SAFE_GEN}${extra}
Верни ТОЛЬКО JSON с ключами: name, age (целое число; если есть романтика — не меньше 18), gender, pronouns, tagline (до 120 символов), looks, personality, bio, interests, speech, behavior, relations, greeting (первое сообщение персонажа; к {{user}} обращайся по имени только как к собеседнику: «{{user}}, …» или «…, {{user}}?», действия в *звёздочках*, обращается к {{user}}), scenario (используй {{char}} и {{user}}), examples (2–3 строки диалога вида "{{user}}: …\\n{{char}}: …"), genres (массив из id: ${C.genres.map((g) => `${g.id} (${g.name})`).join(', ')}), tags (3–6 коротких тегов), rating (одно из: ${RATINGS.join(', ')}). Все тексты — живые, конкретные, по-русски, каждое поле 1–3 предложения, без воды.` }], { max: 1500 });
  if (r && typeof r === 'object') {
    const romance = flirt || (Array.isArray(r.genres) && r.genres.some((g) => romIds(C).has(g)));
    if (romance) { r.age = Math.max(18, parseInt(r.age) || 18); if (SCHOOL_RE.test(schoolText(r, Object.keys(CHAR_TEXT)))) fail(502, 'ИИ придумал персонажа со школой — для романтики это запрещено. Нажмите «Сгенерировать» ещё раз.'); }
    if (nsfw) r.rating = '18+';
  }
  return json({ char: r });
}, { slot: 'user' });
on('POST', 'ai/field', async (ctx) => {
  await canSubmit(ctx); const b = ctx.body; const label = str(b.label, 60); const ch = b.char || {};
  const t = await AI.complete([{ role: 'user', content: `Перепиши поле «${label}» анкеты персонажа ролевой платформы, сохранив согласованность с остальной анкетой. ${SAFE_GEN}\nАнкета:\n${Object.entries(CHAR_TEXT).map(([k]) => (ch[k] && k !== b.key ? `${k}: ${str(ch[k], 800)}` : '')).filter(Boolean).join('\n')}\nТекущее значение: ${str(ch[b.key], 1500) || '—'}\nВыведи только новый текст поля по-русски, 1–4 предложения${b.key === 'greeting' ? ', действия в *звёздочках*' : ''}. Без кавычек и пояснений.` }], { max: 500, temp: 0.9 });
  return json({ text: t.replace(/^["«]|["»]$/g, '') });
}, { slot: 'user' });
on('POST', 'ai/universe', async (ctx) => {
  await canSubmit(ctx); const u = ctx.body.uni || {};
  const r = await AI.completeJSON([{ role: 'user', content: `Дополни вымышленную вселенную для ролевых историй. Сохрани то, что уже написано, и заполни пустые поля. ${SAFE_GEN}\nТекущие поля: ${JSON.stringify(Object.fromEntries(Object.keys(UNI_TEXT).map((k) => [k, str(u[k], 800)])))}\nВерни ТОЛЬКО JSON с ключами ${Object.keys(UNI_TEXT).join(', ')} — по-русски, каждое 1–4 предложения.` }], { max: 1800 });
  return json({ uni: r });
}, { slot: 'user' });

// AI Creator образа пользователя: пол (обязательно), местоимения и пожелания — остальное придумывает ИИ.
on('POST', 'ai/persona', async (ctx) => {
  await needLogin(ctx); const b = ctx.body;
  const gender = str(b.gender, 40).trim(); if (!gender) fail(400, 'Укажите пол');
  const pronouns = str(b.pronouns, 40).trim(), idea = str(b.idea, 1500).trim(); const teen = ctx.user.age === 'teen';
  const keys = PERSONA_KEYS.filter((k) => !['gender', 'pronouns'].includes(k));
  const r = await AI.completeJSON([{ role: 'user', content: `Придумай образ пользователя для ролевой платформы — героя, за которого пользователь будет играть в историях с AI-персонажами.
Пол: ${gender}.${pronouns ? ` Местоимения: ${pronouns}.` : ''}${idea ? ` Пожелания пользователя (внешность, характер, что угодно): «${idea}».` : ' Пожеланий нет — придумай интересный, живой образ сам.'}
${teen ? 'Пользователь несовершеннолетний: возраст героя — 14–17 лет, без романтических подробностей.' : 'Возраст героя — от 18 лет. Если герой учится — только в университете или колледже, не в школе.'} Без откровенных сексуальных описаний.
Верни ТОЛЬКО JSON с ключами: ${keys.join(', ')}. Значения — по-русски, живо и конкретно: name — имя (можно с фамилией), age — число лет строкой, short — 1 предложение о герое, hair/eyes/height/clothes — коротко, features/extra — 1–2 предложения, traits/behavior — 1–3 предложения, temper/manner/interests/habits/prefs/occupation/hobbies — коротко, bio и backstory — по 2–4 предложения, other — 1 предложение или пустая строка.` }], { max: 1300 });
  const p = {}; for (const k of keys) p[k] = str(r?.[k], k === 'bio' || k === 'backstory' ? 2000 : 600).trim();
  if (!teen && parseInt(p.age) > 0 && parseInt(p.age) < 18) p.age = '18';
  if (!p.name) fail(502, 'ИИ не придумал имя — нажмите ещё раз');
  return json({ persona: { ...p, gender, pronouns } });
}, { slot: 'user' });

// --- генерация аватарки по описанию персонажа или образа ---
// Стиль ставится В НАЧАЛО промпта и повторяется в конце: FLUX сильнее всего слушает начало описания.
const IMG_STYLES = {
  real: { pre: 'Photorealistic portrait photograph of', post: 'photorealistic, 85mm lens, soft natural light, shallow depth of field, detailed skin', llm: 'a realistic photograph' },
  anime: { pre: 'Anime style illustration, 2D anime character portrait of', post: '2D anime art, cel shading, clean line art, expressive anime eyes, vibrant colors, NOT a photo, not photorealistic, not 3D', llm: 'a 2D anime illustration (anime character design, not a photo, no camera or photo terms)' },
  art: { pre: 'Digital painting, semi-realistic fantasy art portrait of', post: 'digital painting, painterly brush strokes, cinematic lighting, artstation style, not a photo', llm: 'a semi-realistic digital painting (not a photo, no camera terms)' },
};
// Слова «про фотографию», которые текстовая модель могла вставить, — убираем для рисованных стилей.
const PHOTO_WORDS = /\b((realistic|detailed|natural) skin( texture)?|photo\w*|realistic|realism|hyper-?real\w*|lifelike|dslr|camera|lens|\d+\s?mm|bokeh|depth of field|raw photo|film grain|skin pores?|real person)\b,?/gi;
const IMG_DAY_LIMIT = 40;
// Сборка английского промпта для FLUX. mode: 'portrait' (аватарка) или 'scene' (снимок момента из истории).
async function imagePrompt({ f, text, age, style, mode = 'portrait', scene = '', look = '' }) {
  const ST = IMG_STYLES[style] || IMG_STYLES.real;
  const safe = `fully clothed, safe for work, no nudity, no text, no watermark, no logo${age >= 18 ? ', adult' : ''}`;
  // Пол и возраст переводим сами и ставим в начало — FLUX не понимает русский и без этого рисует «по умолчанию».
  const gtxt = `${f('gender', 40)} ${f('pronouns', 40)}`.toLowerCase();
  const w = (x) => new RegExp(`(^|[^a-zа-яё])(${x})([^a-zа-яё]|$)`);
  const sex = /жен|девуш|девоч|female|woman|girl/.test(gtxt) || w('она|ее|её|she|her').test(gtxt) ? 'f' : /муж|парен|мальч|male|\bman\b|\bboy\b/.test(gtxt) || w('он|его|he|him').test(gtxt) ? 'm' : '';
  const who = sex === 'm' ? (age >= 18 ? 'man' : age > 0 ? 'teenage boy' : 'young man') : sex === 'f' ? (age >= 18 ? 'woman' : age > 0 ? 'teenage girl' : 'young woman') : 'person';
  const subject = `${age > 0 ? `a ${age}-year-old ` : 'a '}${who}`.replace(/^a (8\d?|11|18)-/, 'an $1-');
  const sexTags = sex === 'm' ? 'male, masculine features, handsome man' : sex === 'f' ? 'female, feminine features' : '';
  const keep = `The character is ${subject}${sex ? ` (${sex === 'm' ? 'MALE' : 'FEMALE'} — keep this gender)` : ''}.`;
  const task = mode === 'scene'
    ? `Write ONE English description (45-75 words) of a single image that captures THIS moment of a story. The picture will be ${ST.llm}. ${keep} Show only this character (the other person is the viewer and is not shown), seen from the viewer's point of view, medium shot. Describe: the character's appearance${look ? ' — it MUST match the AVATAR description exactly (same hair, eyes, face, outfit, colors)' : ' (consistent with the profile)'}, their pose, gesture, facial expression and what they are doing right now, the setting, lighting and mood of the moment. Do not mention the art style, photography or camera. Keep it tasteful and non-sexual even for romantic moments. Output only the description, no quotes.${look ? `\n\nAVATAR (how the character really looks — follow it):\n${look}` : ''}\n\nCHARACTER PROFILE:\n${text}\n\nTHE MOMENT (from the story):\n${scene}`
    : `Write ONE English description (35-60 words) of this character's appearance for an image generation model. The picture will be ${ST.llm}. ${keep} Head-and-shoulders portrait, centered, looking at the viewer, expression matching the personality, simple background. Describe only what is visible: apparent age, gender, face, hair, eyes, clothing, accessories, expression. Do not mention the art style, photography or camera. Never sexualize. Output only the description, no quotes.\n\n${text}`;
  const llm = AI.complete([{ role: 'user', content: task }], { max: 230, temp: 0.7 }).catch(() => '');
  let en = (await Promise.race([llm, sleep(10000).then(() => '')])) || (look || text).replace(/\n/g, '; ');
  const lead = /^\s*(a |an )?((close-?up|head-and-shoulders|medium shot|portrait|picture|image|photo\w*|illustration|drawing|painting|scene)[\s,]*)+of\s+/i;
  en = en.replace(/^["'«]|["'»]$/g, '').replace(lead, '').slice(0, 1100);
  // Страховка: если модель перепутала пол — исправляем слова в описании.
  if (sex === 'm') en = en.replace(/\b(young )?(woman|lady)\b/gi, '$1man').replace(/\bgirl\b/gi, 'guy').replace(/\bfemale\b/gi, 'male').replace(/\bshe\b/gi, 'he').replace(/\bher\b/gi, 'his').replace(/\bhers\b/gi, 'his');
  if (sex === 'f') en = en.replace(/\b(young )?man\b/gi, '$1woman').replace(/\b(boy|guy)\b/gi, 'girl').replace(/\bmale\b/gi, 'female').replace(/\bhe\b/gi, 'she').replace(/\bhis\b/gi, 'her').replace(/\bhim\b/gi, 'her');
  if (style !== 'real') en = en.replace(PHOTO_WORDS, '').replace(/\s+,/g, ',').replace(/,\s*(,|$)/g, '$1').replace(/\s{2,}/g, ' ').replace(lead, '');
  const pre = mode === 'scene' ? ST.pre.replace(/portrait/i, 'scene').replace(/ of$/, ' showing') : ST.pre;
  const same = look ? ` Same character as the reference: ${look.replace(/\s+/g, ' ').slice(0, 450)}.` : '';
  return `${pre} ${subject}, ${en.trim().replace(/\.$/, '')}.${same} ${sexTags ? sexTags + ', ' : ''}${ST.post}, ${safe}`;
}
on('POST', 'ai/avatar', async (ctx) => {
  const b = ctx.body; const kind = b.kind === 'persona' ? 'persona' : 'char';
  if (kind === 'char') await canSubmit(ctx); else await needLogin(ctx);
  // лимит генераций в день на аккаунт (картинки расходуют кредиты NVIDIA)
  const u = { ...ctx.user }; delete u.id; delete u.created; const day = today();
  if (!ctx.admin) { if (u.imgDay !== day) { u.imgDay = day; u.imgN = 0; } if ((u.imgN || 0) >= IMG_DAY_LIMIT) fail(429, `Лимит генераций аватарок на сегодня (${IMG_DAY_LIMIT}) исчерпан`); }
  const d = b.data || {}; const f = (k, n = 300) => str(d[k], n).trim();
  const desc = kind === 'char'
    ? [['Имя', f('name', 80)], ['Возраст', f('age', 10)], ['Пол', f('gender', 40)], ['Коротко', f('tagline', 200)], ['Внешность', f('looks', 1200)], ['Характер', f('personality', 300)]]
    : [['Имя', f('name', 80)], ['Возраст', f('age', 20)], ['Пол', f('gender', 40)], ['Кратко', f('short', 200)], ['Волосы', f('hair')], ['Глаза', f('eyes')], ['Рост', f('height', 60)], ['Одежда', f('clothes')], ['Особенности', f('features')], ['Детали', f('extra')], ['Характер', f('traits')]];
  const text = desc.filter(([, v]) => v).map(([l, v]) => `${l}: ${v}`).join('\n');
  if (!f('looks', 10) && !f('hair', 10) && !f('features', 10) && !f('short', 10) && !f('tagline', 10)) fail(400, 'Сначала опишите внешность — по ней будет нарисован аватар');
  const base = await imagePrompt({ f, text, age: parseInt(d.age) || 0, style: IMG_STYLES[b.style] ? b.style : 'real' });
  const n = Math.max(1, Math.min(3, parseInt(b.n) || 3));
  const VAR = ['', ', slightly different angle', ', warm light'];
  const deadline = Math.min(Date.now() + 38000, ctx.t0 + 55000);
  const res = await Promise.allSettled(Array.from({ length: n }, (_, i) => generateImage(base + VAR[i], { deadline })));
  const images = res.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  if (!images.length) { const e = res.find((r) => r.status === 'rejected')?.reason; throw e instanceof ImageError ? new HttpError(e.status, e.message) : e; }
  if (!ctx.admin) { u.imgN = (u.imgN || 0) + 1; await S.putUser(ctx.id, u); }
  return json({ images, model: ctx.admin ? imageModel() : undefined });
}, { slot: 'user' });

// --- снимки сцен в истории ---
// Внешность и стиль берём с аватарки персонажа: модель с «зрением» описывает её один раз, результат хранится у персонажа.
const LOOK_Q = 'You are helping an artist redraw THIS SAME character in a new scene. Reply in English, compact, exactly two lines.\nLine 1 — "STYLE: anime" if it is a 2D anime/manga/cel-shaded illustration, "STYLE: photo" if it is a realistic photograph, "STYLE: painting" if it is a digital painting, 3D render or semi-realistic art.\nLine 2 — "LOOK: " then gender, apparent age, face, hair (color, length, style, accessories), eyes (color), skin tone, distinctive features, outfit (items and colors). Ignore the background.';
async function avatarLook(c) {
  const ref = c.thumb || c.img; const fallback = { look: c.look || '', style: c.lookStyle || c.artStyle || 'real' };
  if (!ref) return fallback;
  const key = createHash('sha1').update(ref).digest('hex').slice(0, 16);
  if (c.lookFor === key && c.look) return { look: c.look, style: c.lookStyle || c.artStyle || 'real' };
  if (c.lookFail === key && Date.now() - (c.lookFailAt || 0) < 2 * 3600e3) return fallback; // недавно не получилось — не ждём снова
  const t = await describeImage(ref, LOOK_Q, { deadline: Date.now() + 8000 });
  if (!t) { const full = await S.getChar(c.id); if (full) { full.lookFail = key; full.lookFailAt = Date.now(); await S.putChar(full); } return fallback; }
  const st = /STYLE:\s*anime/i.test(t) ? 'anime' : /STYLE:\s*photo/i.test(t) ? 'real' : /STYLE:\s*painting/i.test(t) ? 'art' : '';
  const look = (t.match(/LOOK:\s*([\s\S]+)/i)?.[1] || t).replace(/\s+/g, ' ').trim().slice(0, 600);
  const full = await S.getChar(c.id); if (full) { full.look = look; full.lookFor = key; full.lookStyle = st; await S.putChar(full); }
  return { look, style: st || c.artStyle || 'real' };
}

const sceneAllowed = (ctx, C) => ctx.user.plan === 'premium' || ctx.user.plan === 'creator' || !!({ ...DEF_CFG.scenes, ...(C.scenes || {}) }).free;
const stripMarks = (t) => String(t || '').replace(/[*_]/g, '').replace(/\s+/g, ' ').trim();
on('POST', 'stories/:sid/scene', async (ctx) => {
  const st = await ownStory(ctx); const C = await cfg();
  if (!sceneAllowed(ctx, C)) fail(403, 'Снимки сцен доступны на Premium и Creator');
  const m = await S.getMsg(str(ctx.body.mid, 40)); if (!m || m.storyId !== st.id || m.role !== 'a') fail(404, 'Сообщение не найдено');
  const c = await S.getChar(st.charId); if (!c) fail(404, 'Персонаж удалён');
  if (!(c.age >= 18)) fail(403, 'Снимки сцен доступны для персонажей от 18 лет');
  const SC = { ...DEF_CFG.scenes, ...(C.scenes || {}) }; const lim = SC.day[ctx.user.plan] || SC.day.free;
  const u = { ...ctx.user }; delete u.id; delete u.created; const day = today();
  if (!ctx.admin) { if (u.sceneDay !== day) { u.sceneDay = day; u.sceneN = 0; } if ((u.sceneN || 0) >= lim) fail(429, `Лимит снимков на сегодня (${lim}) исчерпан`); }
  const d = { name: c.name, age: c.age, gender: c.gender, pronouns: c.pronouns, tagline: c.tagline, looks: c.looks };
  const f = (k, n = 300) => str(d[k], n).trim();
  const text = [['Имя', f('name', 80)], ['Возраст', String(c.age)], ['Пол', f('gender', 40)], ['Коротко', f('tagline', 200)], ['Внешность', f('looks', 1200)]].filter(([, v]) => v).map(([l, v]) => `${l}: ${v}`).join('\n');
  const scene = [st.place && `Место: ${st.place}`, st.mood && `Атмосфера: ${st.mood}`, stripMarks(m.text).slice(0, 1600)].filter(Boolean).join('\n');
  const al = await avatarLook(c); const look = al.look; const style = c.sceneStyle || c.artStyle || al.style;
  const prompt = await imagePrompt({ f, text, age: c.age, style, mode: 'scene', scene, look });
  let img; try { img = await generateImage(prompt, { deadline: Math.max(Date.now() + 15000, Math.min(Date.now() + 40000, ctx.t0 + 56000)) }); } catch (e) { throw e instanceof ImageError ? new HttpError(e.status, e.message) : e; }
  const mid = await S.addMedia(st.id, img.replace(/^data:image\/\w+;base64,/, '')); await S.setMsgImg(m.id, mid);
  if (!ctx.admin) { u.sceneN = (u.sceneN || 0) + 1; await S.putUser(ctx.id, u); }
  return json({ img: mid });
}, { slot: 'user' });
on('GET', 'media/:iid', async (ctx) => {
  const md = await S.getMedia(ctx.p.iid); if (!md || !(await S.getStory(ctx.id, md.storyId))) fail(404, 'Не найдено');
  return new Response(Buffer.from(md.data, 'base64'), { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=31536000, immutable' } });
});

// --- жалобы и статистика ---
on('POST', 'reports', async ({ id, body }) => { await S.addReport(id, { id: uid('r_'), kind: body.kind === 'universe' ? 'universe' : 'character', target: str(body.id, 40), reason: str(body.reason, 100), text: str(body.text, 500) }); return json({ ok: true }); });
on('GET', 'admin/reports', async (ctx) => { needAdmin(ctx); return json({ reports: await S.listReports() }); });
on('PATCH', 'admin/reports/:rid', async (ctx) => { needAdmin(ctx); await S.setReport(ctx.p.rid, ctx.body.status === 'hidden' ? 'hidden' : 'dismissed'); return json({ ok: true }); });
on('GET', 'admin/stats', async (ctx) => { needAdmin(ctx); return json({ queue: await S.qStats(), stats: await S.stats(), ai: { configured: AI.aiConfigured(), model: AI.activeModel(), fallback: AI.FALLBACK || null, fast: AI.FAST || null, image: imageModel(), ...visionInfo(), ...(AI.aiConfigured() ? await AI.modelsInfo() : {}) }, db: !!process.env.DATABASE_URL }); });

// ---------- вход ----------
async function handle(req) {
  const url = new URL(req.url);
  const path = (url.searchParams.get('p') ?? url.pathname.replace(/^\/api\/?/, '')).replace(/^\/+|\/+$/g, '');
  const r = routes.find((x) => x.method === req.method && x.re.test(path));
  if (!r) return json({ error: 'Не найдено' }, 404);
  await loadStore(); await S.ensure();
  const ses = await session(req);
  const ctx = { ...ses, req, t0: Date.now(), p: path.match(r.re).groups || {}, body: req.method === 'GET' || req.method === 'DELETE' ? {} : await readJson(req) };
  let res, slot = null;
  try {
    if (r.slot) { slot = await takeSlot(ctx, r.slot === 'bg' ? { prio: 0.5, maxWait: 15000 } : {}); if (!slot) fail(503, BUSY_MSG); }
    res = await AI.REQ.run({ deadline: ctx.t0 + 55000 }, () => r.fn(ctx));
  }
  catch (e) { res = json({ error: e.message || 'Ошибка сервера' }, e.status || 500); if (!(e instanceof HttpError) && !(e instanceof AI.AiError)) console.error(e); }
  finally { if (slot) await slot.release(); }
  if (ses.set.length && !(res.headers.get('set-cookie') || '').includes('rp_uid=')) { const h = new Headers(res.headers); for (const c of ses.set) h.append('Set-Cookie', c); res = new Response(res.body, { status: res.status, headers: h }); }
  return res;
}

export default {
  async fetch(req) {
    try { return await handle(req); }
    catch (e) { console.error(e); return json({ error: 'Ошибка сервера: ' + (e.message || e) }, 500); }
  },
};
