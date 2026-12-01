// Генерация аватарок через NVIDIA (тот же NVIDIA_API_KEY). Основная модель — FLUX.1-schnell
// (быстрая, разрешена для коммерческого использования). Если модель недоступна — пробуем следующую.
const BASE = (process.env.NVIDIA_IMAGE_BASE_URL || 'https://ai.api.nvidia.com/v1/genai').replace(/\/$/, '');
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
// body — тело запроса под схему конкретной модели (лишние поля NVIDIA отклоняет)
const KNOWN = {
  'black-forest-labs/flux.1-schnell': (prompt) => ({ prompt, width: 1024, height: 1024, steps: 4 }),
  'black-forest-labs/flux.2-klein-4b': (prompt) => ({ prompt, width: 1024, height: 1024, steps: 4 }),
  'black-forest-labs/flux.1-dev': (prompt) => ({ prompt, mode: 'base', cfg_scale: 3.5, width: 1024, height: 1024, steps: 28 }),
};
const MODELS = () => [...new Set([...list(process.env.NVIDIA_IMAGE_MODEL), ...Object.keys(KNOWN)])];
const dead = new Map();
let good = '';
export class ImageError extends Error { constructor(msg, status = 502) { super(msg); this.status = status; } }

// Достаём картинку из ответа: формат NVIDIA (artifacts[].base64) или OpenAI-совместимый (data[].b64_json).
function pick(j) {
  const a = j?.artifacts?.[0];
  if (a) { if (a.finishReason === 'CONTENT_FILTERED') return { filtered: true }; if (a.base64) return { b64: a.base64 }; }
  const d = j?.data?.[0]; if (d?.b64_json) return { b64: d.b64_json };
  if (typeof j?.image === 'string') return { b64: j.image.replace(/^data:image\/\w+;base64,/, '') };
  return {};
}

// Одна картинка: перебор моделей. Возвращает data:image/jpeg;base64,…
export async function generateImage(prompt, { deadline = Date.now() + 40000 } = {}) {
  if (!process.env.NVIDIA_API_KEY) throw new ImageError('ИИ не настроен: добавьте NVIDIA_API_KEY', 503);
  const now = Date.now();
  const order = [good, ...MODELS()].filter((m, i, a) => m && a.indexOf(m) === i && !((dead.get(m) || 0) > now));
  let last = '', filtered = false;
  for (const m of order.length ? order : MODELS()) {
    const left = deadline - Date.now(); if (left < 4000) break;
    const body = (KNOWN[m] || KNOWN['black-forest-labs/flux.1-schnell'])(prompt);
    let r;
    try {
      r = await fetch(`${BASE}/${m}`, { method: 'POST', signal: AbortSignal.timeout(Math.min(30000, left)),
        headers: { Authorization: `Bearer ${process.env.NVIDIA_API_KEY}`, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
    } catch (e) { last = `${m}: ${e.name === 'TimeoutError' ? 'не ответила вовремя' : 'нет связи'}`; dead.set(m, Date.now() + 5 * 60e3); continue; }
    if (r.status === 401 || r.status === 403) throw new ImageError(`NVIDIA отклонила ключ для картинок (${r.status}). Проверьте NVIDIA_API_KEY.`, 503);
    if (!r.ok) { last = `${m}: ${r.status} ${(await r.text().catch(() => '')).slice(0, 120)}`; dead.set(m, Date.now() + ([404, 410, 422, 400].includes(r.status) ? 30 * 60e3 : 3 * 60e3)); continue; }
    const out = pick(await r.json().catch(() => ({})));
    if (out.filtered) { filtered = true; last = `${m}: фильтр контента`; continue; }
    if (out.b64) { good = m; return 'data:image/jpeg;base64,' + out.b64; }
    last = `${m}: пустой ответ`;
  }
  if (filtered) throw new ImageError('Фильтр безопасности NVIDIA не пропустил описание. Измените внешность или стиль и попробуйте ещё раз.', 422);
  throw new ImageError(`Не удалось сгенерировать картинку. Последняя ошибка — ${last || 'нет доступных моделей'}`);
}
export const imageModel = () => good || MODELS()[0];
