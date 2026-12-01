// Работа с NVIDIA NIM (формат OpenAI chat completions). Ключ берётся только из переменных окружения.
//
// Автовыбор модели: если модель не отвечает (снята с API — 404/410, перегружена — 429/5xx, таймаут, пустой ответ),
// сервер сам берёт следующую. Кандидаты: NVIDIA_MODEL (можно несколько через запятую) → NVIDIA_FALLBACK_MODEL →
// все чат-модели из списка, который отдаёт сам NVIDIA (GET /v1/models). Рабочая модель запоминается и идёт первой,
// а «мёртвые» пропускаются 30 минут.
const BASE = (process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, '');
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const CONFIGURED = list(process.env.NVIDIA_MODEL);
export const MODEL = CONFIGURED[0] || 'meta/llama-3.3-70b-instruct';
export const FALLBACK = list(process.env.NVIDIA_FALLBACK_MODEL).join(', ');
export const FAST = process.env.NVIDIA_FAST_MODEL || ''; // для памяти и служебных задач (пусто — та же цепочка, что и для чата)
export const aiConfigured = () => !!process.env.NVIDIA_API_KEY;

export class AiError extends Error { constructor(msg, status = 502) { super(msg); this.status = status; } }

// ---------- список моделей и их состояние ----------
// Порядок предпочтения среди моделей из каталога NVIDIA (сильные чат-модели, хорошо пишущие по-русски).
const PREFER = [/deepseek-v3/i, /qwen3.*(235b|480b|instruct)/i, /kimi-k2/i, /glm-4/i, /llama-4-maverick/i, /nemotron.*(super|ultra)/i, /llama-3\.3-70b/i,
  /llama-3\.1-405b/i, /mistral-large|mistral-medium/i, /qwen2\.5-72b/i, /llama-3\.1-70b/i, /gemma-3-27b/i, /gpt-oss-120b/i, /mixtral-8x22b/i];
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
      const rank = (id) => { const i = PREFER.findIndex((re) => re.test(id)); return i < 0 ? PREFER.length + (/instruct|chat|-it\b/i.test(id) ? 0 : 1) : i; };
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
const MAX_MODELS = 8;      // сколько разных моделей пробуем за один запрос
const BUDGET_MS = 40000;   // общий бюджет на перебор (лимит функции Vercel — 60 с)
const HEADERS_MS = 20000;  // сколько ждём начала ответа от одной модели
const TOTAL = { stream: 55000, plain: 45000 };

async function call(model, messages, { stream, max, temp, stop, signal }) {
  const body = { model, messages, temperature: temp, top_p: 0.9, max_tokens: max, stream };
  if (stop && stop.length) body.stop = stop;
  const head = new AbortController(); const t = setTimeout(() => head.abort(new DOMException('headers timeout', 'TimeoutError')), HEADERS_MS);
  try {
    return await fetch(BASE + '/chat/completions', {
      method: 'POST', signal: AbortSignal.any([head.signal, AbortSignal.timeout(stream ? TOTAL.stream : TOTAL.plain), ...(signal ? [signal] : [])]),
      headers: { Authorization: `Bearer ${process.env.NVIDIA_API_KEY}`, 'Content-Type': 'application/json', Accept: stream ? 'text/event-stream' : 'application/json' },
      body: JSON.stringify(body),
    });
  } finally { clearTimeout(t); }
}

export async function request(messages, { stream = false, max = 700, temp = 0.85, stop, signal, model, exclude = new Set() } = {}) {
  if (!aiConfigured()) throw new AiError('ИИ не настроен: добавьте NVIDIA_API_KEY в переменные окружения Vercel', 503);
  const t0 = Date.now(); const tried = []; let last;
  for (const m of await candidates(model || FAST, exclude)) {
    if (tried.length >= MAX_MODELS || (tried.length && Date.now() - t0 > BUDGET_MS)) break;
    tried.push(m);
    for (let attempt = 0; attempt < 2; attempt++) {
      let r;
      try { r = await call(m, messages, { stream, max, temp, stop, signal }); }
      catch (e) {
        if (signal?.aborted) throw e;
        last = e?.name === 'TimeoutError' ? `${m}: не ответила вовремя` : `${m}: нет связи (${e.message})`;
        if (e?.name !== 'TimeoutError' && attempt === 0) { await new Promise((ok) => setTimeout(ok, 600)); continue; }
        dead.set(m, Date.now() + 5 * 60e3); break;
      }
      if (r.ok) { good = m; dead.delete(m); return { res: r, model: m }; }
      const txt = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 160);
      if (r.status === 401 || r.status === 403) throw new AiError(`NVIDIA отклонила ключ (${r.status}). Проверьте NVIDIA_API_KEY в Vercel.`, 503);
      last = `${m}: ${r.status}${txt ? ' ' + txt : ''}`;
      if ([502, 503, 504].includes(r.status) && attempt === 0) { await new Promise((ok) => setTimeout(ok, 600)); continue; }
      // 404/410 — модель снята или нет доступа; 400/422 — модель не принимает запрос; 429/5xx — перегружена
      dead.set(m, Date.now() + (r.status === 429 ? 2 * 60e3 : [404, 410, 400, 422].includes(r.status) ? DEAD_MS : 5 * 60e3));
      break;
    }
  }
  if (!tried.length) throw new AiError('Нет доступных моделей NVIDIA. Укажите NVIDIA_MODEL в Vercel.', 503);
  throw new AiError(`Ни одна модель NVIDIA не ответила (попробовано ${tried.length}). Последняя ошибка — ${last}`, 502);
}

// Убираем «размышления» моделей вида <think>…</think>
export const stripThink = (s) => s.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').replace(/^\s+/, '');

// Поток текста: вызывает onDelta(кусок) по мере генерации, возвращает итоговый текст.
// Если модель вернула пустой ответ — тихо пробуем следующую (пользователь ещё ничего не увидел).
export async function streamText(messages, opts = {}, onDelta) {
  const exclude = new Set();
  for (let round = 0; round < 3; round++) {
    const { res, model } = await request(messages, { ...opts, stream: true, exclude });
    const reader = res.body.getReader(); const dec = new TextDecoder();
    let buf = '', raw = '', sent = '';
    const emit = () => { const clean = stripThink(raw); if (clean.length > sent.length && clean.startsWith(sent)) { onDelta(clean.slice(sent.length)); sent = clean; } };
    try {
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim(); if (data === '[DONE]') continue;
          try { const j = JSON.parse(data); const d = j.choices?.[0]?.delta?.content; if (d) { raw += d; emit(); } } catch {}
        }
      }
    } catch (e) {
      if (opts.signal?.aborted) return stripThink(raw).trim();
      if (stripThink(raw).trim()) return stripThink(raw).trim(); // обрыв посреди ответа: сохраняем полученное
      if (e?.name !== 'TimeoutError') throw e;
    }
    const text = stripThink(raw).trim();
    if (text || sent) return text;
    exclude.add(model); dead.set(model, Date.now() + 5 * 60e3); if (good === model) good = '';
  }
  throw new AiError('Модели NVIDIA вернули пустой ответ — попробуйте ещё раз', 502);
}

export async function complete(messages, opts = {}) {
  const exclude = new Set(opts.exclude || []);
  for (let round = 0; round < 3; round++) {
    const { res, model } = await request(messages, { ...opts, stream: false, exclude });
    const j = await res.json().catch(() => ({}));
    const text = stripThink(j.choices?.[0]?.message?.content || '').trim();
    if (text) return opts.withModel ? { text, model } : text;
    exclude.add(model);
  }
  throw new AiError('Модели NVIDIA вернули пустой ответ — попробуйте ещё раз', 502);
}

// JSON-ответ (AI Creator, память). Если модель вернула не JSON — пробуем другую модель.
export async function completeJSON(messages, opts = {}) {
  const exclude = new Set();
  for (let round = 0; round < 3; round++) {
    const { text: t, model } = await complete(messages, { temp: 0.7, max: 1400, ...opts, exclude, withModel: true });
    const a = t.indexOf('{'), b = t.lastIndexOf('}');
    if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch {} }
    exclude.add(model);
  }
  throw new AiError('Модели не смогли вернуть корректный JSON — попробуйте ещё раз');
}
