// Работа с NVIDIA NIM (формат OpenAI chat completions). Ключ берётся только из переменных окружения.
const BASE = (process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, '');
export const MODEL = process.env.NVIDIA_MODEL || 'meta/llama-3.3-70b-instruct';
export const FALLBACK = process.env.NVIDIA_FALLBACK_MODEL || '';
export const FAST = process.env.NVIDIA_FAST_MODEL || MODEL; // для памяти и служебных задач
export const aiConfigured = () => !!process.env.NVIDIA_API_KEY;

export class AiError extends Error { constructor(msg, status = 502) { super(msg); this.status = status; } }

async function call(model, messages, { stream, max, temp, stop, signal }) {
  const body = { model, messages, temperature: temp, top_p: 0.9, max_tokens: max, stream };
  if (stop && stop.length) body.stop = stop;
  return fetch(BASE + '/chat/completions', {
    method: 'POST', signal,
    headers: { Authorization: `Bearer ${process.env.NVIDIA_API_KEY}`, 'Content-Type': 'application/json', Accept: stream ? 'text/event-stream' : 'application/json' },
    body: JSON.stringify(body),
  });
}

// Запрос с резервной моделью: если основная вернула ошибку сервера или лимит — пробуем запасную.
export async function request(messages, { stream = false, max = 700, temp = 0.85, stop, signal, model } = {}) {
  if (!aiConfigured()) throw new AiError('ИИ не настроен: добавьте NVIDIA_API_KEY в переменные окружения Vercel', 503);
  const models = [model || MODEL, FALLBACK].filter((m, i, a) => m && a.indexOf(m) === i);
  let last;
  for (const m of models) {
    let r;
    try { r = await call(m, messages, { stream, max, temp, stop, signal }); }
    catch (e) { if (signal?.aborted) throw e; last = new AiError('Нет связи с NVIDIA: ' + e.message); continue; }
    if (r.ok) return { res: r, model: m };
    const txt = (await r.text()).slice(0, 400);
    last = new AiError(`NVIDIA ответила ${r.status} (${m}): ${txt}`, r.status === 401 || r.status === 403 ? 503 : 502);
    if (r.status === 401 || r.status === 403) break; // неверный ключ — запасная модель не поможет
  }
  throw last;
}

// Убираем «размышления» моделей вида <think>…</think>
export const stripThink = (s) => s.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').replace(/^\s+/, '');

// Поток текста: вызывает onDelta(кусок) по мере генерации, возвращает итоговый текст.
export async function streamText(messages, opts, onDelta) {
  const { res } = await request(messages, { ...opts, stream: true });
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
  } catch (e) { if (!opts?.signal?.aborted) throw e; }
  return stripThink(raw).trim();
}

export async function complete(messages, opts = {}) {
  const { res } = await request(messages, { ...opts, stream: false });
  const j = await res.json();
  return stripThink(j.choices?.[0]?.message?.content || '').trim();
}

export async function completeJSON(messages, opts = {}) {
  const t = await complete(messages, { temp: 0.7, max: 1400, ...opts });
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b <= a) throw new AiError('Модель вернула не JSON');
  try { return JSON.parse(t.slice(a, b + 1)); } catch { throw new AiError('Не удалось разобрать JSON от модели'); }
}
