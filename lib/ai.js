// Работа с NVIDIA NIM (формат OpenAI chat completions). Ключ берётся только из переменных окружения.
//
// Автовыбор модели: если модель не отвечает (снята с API — 404/410, перегружена — 429/5xx, таймаут, пустой ответ),
// сервер сам берёт следующую. Кандидаты: NVIDIA_MODEL (можно несколько через запятую) → NVIDIA_FALLBACK_MODEL →
// все чат-модели из списка, который отдаёт сам NVIDIA (GET /v1/models). Рабочая модель запоминается и идёт первой,
// а «мёртвые» пропускаются 30 минут.
import { AsyncLocalStorage } from 'node:async_hooks';
// Общий лимит времени запроса (ожидание в очереди + генерация должны уложиться в лимит Vercel)
export const REQ = new AsyncLocalStorage();
const BASE = (process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, '');
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const CONFIGURED = list(process.env.NVIDIA_MODEL);
export const MODEL = CONFIGURED[0] || 'meta/llama-3.3-70b-instruct';
export const FALLBACK = list(process.env.NVIDIA_FALLBACK_MODEL).join(', ');
export const FAST = process.env.NVIDIA_FAST_MODEL || ''; // для памяти и служебных задач (пусто — та же цепочка, что и для чата)
export const aiConfigured = () => !!process.env.NVIDIA_API_KEY;

export class AiError extends Error { constructor(msg, status = 502) { super(msg); this.status = status; } }

// ---------- список моделей и их состояние ----------
// Порядок предпочтения: сначала быстрые модели без «размышлений» (они укладываются в лимит Vercel 60 с),
// «думающие» (reasoning) — в конце списка: они долго размышляют перед ответом.
const PREFER = [/llama-4-maverick/i, /kimi-k2-instruct/i, /deepseek-v3/i, /mistral-medium|mistral-large/i, /llama-3\.3-70b/i, /qwen3.*instruct/i, /llama-3\.1-70b/i,
  /qwen2\.5-72b/i, /gemma-3-27b/i, /llama-3\.1-405b/i, /glm-4/i, /nemotron.*super/i, /mixtral-8x22b/i];
const SLOW = /r1|think|qwq|reason|gpt-oss|ultra|magistral|qwen3-235b-a22b$|-8b|-7b|-3b|-1b|mini|small|nano|tiny/i;
// Не чат-модели: эмбеддинги, реранкеры, фильтры безопасности, распознавание, код-специализированные и т.п.
const NOT_CHAT = /embed|rerank|retriev|guard|safety|reward|clip|vlm|vision|vila|neva|kosmos|fuyu|deplot|paligemma|ocr|parse|detector|translate|asr|tts|whisper|audio|bge|arctic-embed|starcoder|codegemma|codellama|coder|-base\b|nv-embed|nemoretriever|cosmos|riva|flux|sdxl|stable|sana|grounding|chart|segment|depth|pii|topic-control|content-safety|jailbreak/i;
let catalog = { ids: [], exp: 0, loading: null };
const dead = new Map(); // модель → время, до которого её пропускаем
let good = ''; // последняя модель, ответившая успешно
const DEAD_MS = 30 * 60e3;

async function loadCatalog() {
  if (catalog.exp > Date.now()) return catalog.ids;
  if (catalog.loading) return catalog.loading;
  catalog.loading = (async () => {
    try {
      const r = await fetch(BASE + '/models', { headers: { Authorization: `Bearer ${process.env.NVIDIA_API_KEY}` }, signal: AbortSignal.timeout(6000) });
      if (!r.ok) throw new Error(String(r.status));
      const j = await r.json();
      const ids = (j.data || []).map((m) => String(m.id || '')).filter((id) => id && !NOT_CHAT.test(id));
      const rank = (id) => { if (SLOW.test(id)) return 100; const i = PREFER.findIndex((re) => re.test(id)); return i < 0 ? PREFER.length + (/instruct|chat|-it\b/i.test(id) ? 0 : 1) : i; };
      ids.sort((a, b) => rank(a) - rank(b) || (/instruct/i.test(b) ? 1 : 0) - (/instruct/i.test(a) ? 1 : 0));
      catalog = { ids, exp: Date.now() + 10 * 60e3, loading: null };
    } catch { catalog = { ids: catalog.ids, exp: Date.now() + 60e3, loading: null }; } // нет списка — работаем с заданными моделями
    return catalog.ids;
  })();
  return catalog.loading;
}

async function candidates(prefer, exclude) {
  const now = Date.now();
  const ids = await loadCatalog();
  const all = [prefer, good, ...CONFIGURED, ...list(process.env.NVIDIA_FALLBACK_MODEL), MODEL, ...ids];
  const out = [...new Set(all.filter(Boolean))].filter((m) => !exclude.has(m) && !((dead.get(m) || 0) > now));
  // Если всё помечено нерабочим — всё равно пробуем заданные модели заново.
  return out.length ? out : [...new Set([...CONFIGURED, MODEL, ...ids.slice(0, 3)])].filter((m) => !exclude.has(m));
}

export const activeModel = () => good || MODEL;
export async function modelsInfo() { const ids = await loadCatalog(); return { active: activeModel(), configured: CONFIGURED.length ? CONFIGURED : [MODEL], available: ids.length, top: ids.slice(0, 12), dead: [...dead].filter(([, t]) => t > Date.now()).map(([m]) => m) }; }

// ---------- запрос ----------
// Всё идёт потоком (и чат, и AI Creator, и память): так сразу видно, что модель жива, а зависшую можно бросить
// и перейти к следующей, не дожидаясь обрыва функции Vercel (60 с).
const DEADLINE_MS = 50000;    // весь ответ должен уложиться, иначе Vercel вернёт 504
const FIRST_BYTE_MS = 12000;  // ждём начала ответа от модели
const FIRST_TEXT_MS = 22000;  // ждём первого слова ответа (не «размышлений») с момента запроса
const STALL_MS = 12000;       // пауза в потоке, после которой модель считаем зависшей
const MIN_LEFT_MS = 8000;     // если до дедлайна меньше — новую модель уже не начинаем
const MAX_MODELS = 8;

class Stop extends Error { constructor(kind) { super(kind); this.kind = kind; } }
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
export const stripThink = (s) => s.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').replace(/^\s+/, '');

// Один прогон одной модели. Возвращает { text, sent } или бросает Stop/HTTP-ошибку.
async function runModel(m, messages, { max, temp, stop, signal, onDelta, deadline }) {
  const ctl = new AbortController(); const t0 = Date.now();
  let why = '', timer = null, gotText = false;
  const arm = (ms, kind) => { clearTimeout(timer); const left = deadline - Date.now(); timer = setTimeout(() => { why = left < ms ? 'deadline' : kind; ctl.abort(); }, Math.max(1, Math.min(ms, left))); };
  const body = { model: m, messages, temperature: temp, top_p: 0.9, max_tokens: max, stream: true };
  if (stop && stop.length) body.stop = stop;
  arm(FIRST_BYTE_MS, 'slow');
  let r;
  try {
    r = await fetch(BASE + '/chat/completions', { method: 'POST', signal: signal ? AbortSignal.any([signal, ctl.signal]) : ctl.signal,
      headers: { Authorization: `Bearer ${process.env.NVIDIA_API_KEY}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' }, body: JSON.stringify(body) });
  } catch (e) { clearTimeout(timer); if (signal?.aborted) throw e; throw why ? new Stop(why) : new Stop('net:' + e.message); }
  if (!r.ok) { clearTimeout(timer); const txt = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160); const e = new Error(txt); e.status = r.status; throw e; }
  const reader = r.body.getReader(); const dec = new TextDecoder();
  let buf = '', raw = '', sent = '';
  const textWait = () => Math.max(1, FIRST_TEXT_MS - (Date.now() - t0));
  arm(textWait(), 'slow');
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim(); if (data === '[DONE]') continue;
        let d; try { d = JSON.parse(data).choices?.[0]?.delta?.content; } catch { continue; }
        if (!d) continue;
        raw += d; const clean = stripThink(raw);
        if (clean) gotText = true;
        if (onDelta && clean.length > sent.length && clean.startsWith(sent)) { onDelta(clean.slice(sent.length)); sent = clean; }
      }
      // пока идут только «размышления» — ждём первое слово не дольше FIRST_TEXT_MS; потом — по паузам в потоке
      arm(gotText ? STALL_MS : textWait(), gotText ? 'stall' : 'slow');
    }
  } catch (e) {
    if (signal?.aborted) { clearTimeout(timer); return { text: stripThink(raw).trim(), sent: !!sent, partial: true }; }
    clearTimeout(timer);
    if (sent) return { text: stripThink(raw).trim(), sent: true, partial: true }; // пользователь уже видит текст — сохраняем полученное
    throw new Stop(why || 'net:' + e.message);
  }
  clearTimeout(timer);
  return { text: stripThink(raw).trim(), sent: !!sent };
}

// Перебор моделей: одна не ответила / зависла / вернула пустое или не то — берём следующую.
async function generate(messages, { max = 700, temp = 0.85, stop, signal, model, onDelta, accept = (t) => !!t, deadline: until, exclude } = {}) {
  if (!aiConfigured()) throw new AiError('ИИ не настроен: добавьте NVIDIA_API_KEY в переменные окружения Vercel', 503);
  const deadline = Math.min(until || REQ.getStore()?.deadline || Infinity, Date.now() + DEADLINE_MS); const tried = []; let last = '', timedOut = false;
  for (const m of await candidates(model || FAST, new Set(exclude || []))) {
    if (tried.length >= MAX_MODELS || deadline - Date.now() < MIN_LEFT_MS) break;
    tried.push(m);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await runModel(m, messages, { max, temp, stop, signal, onDelta, deadline });
        if (r.sent || accept(r.text)) { good = m; dead.delete(m); return { ...r, model: m }; }
        last = `${m}: ${r.text ? 'неподходящий ответ' : 'пустой ответ'}`; dead.set(m, Date.now() + 5 * 60e3); if (good === m) good = '';
      } catch (e) {
        if (signal?.aborted) throw e;
        if (e instanceof Stop) {
          if (e.kind.startsWith('net:') && attempt === 0) { last = `${m}: нет связи`; await wait(500); continue; }
          timedOut ||= !e.kind.startsWith('net:'); last = `${m}: ${e.kind === 'stall' ? 'зависла посреди ответа' : e.kind === 'deadline' ? 'не успела' : e.kind.startsWith('net:') ? 'нет связи' : 'слишком долго думает'}`;
          dead.set(m, Date.now() + 10 * 60e3); if (good === m) good = '';
        } else {
          if (e.status === 401 || e.status === 403) throw new AiError(`NVIDIA отклонила ключ (${e.status}). Проверьте NVIDIA_API_KEY в Vercel.`, 503);
          last = `${m}: ${e.status}${e.message ? ' ' + e.message : ''}`;
          if ([502, 503, 504].includes(e.status) && attempt === 0) { await wait(500); continue; }
          dead.set(m, Date.now() + (e.status === 429 ? 2 * 60e3 : [404, 410, 400, 422].includes(e.status) ? DEAD_MS : 5 * 60e3));
        }
      }
      break;
    }
  }
  if (!tried.length) throw new AiError('Нет доступных моделей NVIDIA. Укажите NVIDIA_MODEL в Vercel.', 503);
  if (timedOut && deadline - Date.now() < MIN_LEFT_MS) throw new AiError(`Модели NVIDIA сейчас отвечают слишком медленно (попробовано ${tried.length}). Нажмите ещё раз — медленные модели будут пропущены.`, 504);
  throw new AiError(`Ни одна модель NVIDIA не ответила (попробовано ${tried.length}). Последняя ошибка — ${last}`, 502);
}

// Чат: текст потоком в onDelta, возвращает итоговый текст.
export async function streamText(messages, opts = {}, onDelta) { const r = await generate(messages, { ...opts, onDelta }); opts.onModel?.(r.model); return r.text; }
export async function complete(messages, opts = {}) { return (await generate(messages, opts)).text; }
// JSON-ответ (AI Creator, память). Если модель вернула не JSON — пробуем другую модель.
const parseJSON = (t) => { const a = t.indexOf('{'), b = t.lastIndexOf('}'); if (a < 0 || b <= a) return null; try { return JSON.parse(t.slice(a, b + 1)); } catch { return null; } };
export async function completeJSON(messages, opts = {}) {
  const r = await generate(messages, { temp: 0.7, max: 1400, ...opts, accept: (t) => !!parseJSON(t) });
  const j = parseJSON(r.text); if (!j) throw new AiError('Модель вернула неполный ответ — попробуйте ещё раз'); return j;
}
