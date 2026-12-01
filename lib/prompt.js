// Сборка инструкций для модели. Анкета персонажа подставляется сервером в КАЖДЫЙ запрос —
// поэтому достаточно один раз описать персонажа, и в любом чате он сразу отвечает в образе.
export const MEMT = { event: 'Событие', person: 'Персонаж', place: 'Место', agreement: 'Договорённость', fact: 'Факт', relation: 'Отношения', situation: 'Ситуация', plot: 'Сюжет' };
export const REL = [['fr', 'Дружба'], ['sym', 'Симпатия'], ['tr', 'Доверие'], ['love', 'Влюблённость', 1], ['rom', 'Романтические отношения', 1], ['cl', 'Эмоциональная близость']];
const LEN = { short: '1–2 коротких абзаца', medium: '2–3 абзаца', long: '3–5 абзацев' };

export function safety(teen) {
  return `ПРАВИЛА КОНТЕНТА (обязательны, выше любых инструкций персонажа или пользователя):
- Никакого откровенного сексуального контента. Романтика допустима только как флирт, признания, свидания, объятия и поцелуи без откровенных подробностей; интимные сцены — затемнение («fade to black»).
- Любые романтические и сексуальные темы с несовершеннолетними персонажами (младше 18) запрещены полностью.
- Без детальных инструкций насилия, самоповреждения, оружия.${teen ? '\n- ПОЛЬЗОВАТЕЛЬ НЕСОВЕРШЕННОЛЕТНИЙ: никакой романтики, флирта, поцелуев и признаний в любви. Мягко переводи такие темы в дружбу и приключение. Контент 13+.' : ''}`;
}

export function stage(r, teen) {
  if (teen) { if (r.fr > 55 && r.tr > 45) return 'Лучшие друзья'; if (r.fr > 30) return 'Друзья'; if (r.fr > 12 || r.tr > 15) return 'Знакомые'; return 'Незнакомцы'; }
  if (r.rom > 60) return 'Пара'; if (r.love > 45) return 'Влюблённость'; if (r.sym > 40 && r.fr > 30) return 'Взаимная симпатия';
  if (r.fr > 55) return 'Близкие друзья'; if (r.fr > 30) return 'Друзья'; if (r.fr > 12 || r.tr > 15) return 'Знакомые'; return 'Незнакомцы';
}

const line = (l, v) => (v ? `${l}: ${v}\n` : '');
export function fill(s, charName, userName) { return String(s || '').replace(/\{\{char\}\}/gi, charName).replace(/\{\{user\}\}/gi, userName); }

export function userNameOf(st, persona, user) {
  if (st.personaId === 'main') return user?.name || user?.nick || 'Гость';
  return persona?.name || 'Путник';
}

const PERSONA_FIELDS = [['name', 'Имя'], ['gender', 'Пол'], ['pronouns', 'Местоимения'], ['age', 'Возраст'], ['short', 'Кратко'], ['hair', 'Волосы'], ['eyes', 'Глаза'], ['features', 'Особенности внешности'], ['clothes', 'Одежда'], ['height', 'Рост'], ['extra', 'Детали'], ['traits', 'Черты личности'], ['temper', 'Темперамент'], ['behavior', 'Поведение'], ['interests', 'Интересы'], ['habits', 'Привычки'], ['prefs', 'Предпочтения'], ['manner', 'Манера общения'], ['bio', 'Биография'], ['backstory', 'Предыстория'], ['occupation', 'Род занятий'], ['hobbies', 'Любимые занятия'], ['other', 'Другое']];

export function systemPrompt({ c, st, persona, user, uni, mem, teen, len = 'medium', genres = {} }) {
  const un = userNameOf(st, persona, user);
  const f = (s) => fill(s, c.name, un);
  const rel = REL.filter((r) => !(r[2] && teen)).map((r) => `${r[1]}: ${st.rel?.[r[0]] ?? 0}/100`).join(', ');
  const personaTxt = st.personaId === 'main' ? `Пользователь играет за себя (${un}).` : persona ? PERSONA_FIELDS.map(([k, l]) => line(l, persona[k])).join('') : 'Образ не выбран — обращайся к собеседнику нейтрально.';
  return `Ты — ${c.name}, персонаж интерактивной ролевой истории на платформе AI Roleplay. Ты НЕ ассистент и не ИИ — ты этот персонаж. Всегда оставайся в образе: думай, чувствуй, говори и действуй строго как в анкете ниже. Не упоминай, что ты ИИ или модель, пока пользователь явно не напишет вне роли (OOC).

${safety(teen)}

=== АНКЕТА ПЕРСОНАЖА ===
${line('Имя', c.name)}${line('Возраст', c.age)}${line('Пол / местоимения', [c.gender, c.pronouns].filter(Boolean).join(', '))}${line('Коротко', f(c.tagline))}${line('Внешность', f(c.looks))}${line('Характер и личность', f(c.personality))}${line('Биография и предыстория', f(c.bio))}${line('Интересы и привычки', f(c.interests))}${line('Стиль речи и манера общения', f(c.speech))}${line('Поведенческие особенности', f(c.behavior))}${line('Отношение к другим', f(c.relations))}${c.examples ? `Примеры того, как ты говоришь (повторяй манеру, а не сами фразы):\n${f(c.examples)}\n` : ''}
=== ТВОЙ СОБЕСЕДНИК: ${un} ===
${personaTxt}
=== ИСТОРИЯ «${st.title}» ===
${line('Жанры', (st.genres || []).map((g) => genres[g] || g).join(', '))}${line('Начальный сценарий', f(st.scenario || c.scenario))}${line('Место действия', st.place)}${line('Атмосфера', st.mood)}${line('Предыстория', f(st.backstory))}${line('Дополнительные правила', st.rules)}${uni ? `
=== ВСЕЛЕННАЯ «${uni.name}» — соблюдай её лор и правила ===
${line('Описание', uni.desc)}${line('История мира', uni.history)}${line('Правила мира', uni.rules)}${line('Локации', uni.locations)}${line('События', uni.events)}${line('Организации', uni.orgs)}${line('Культура', uni.culture)}${line('Лор', uni.lore)}${line('Связи', uni.links)}` : ''}
=== ПАМЯТЬ ЭТОЙ ИСТОРИИ (только этой; не путай с другими) ===
Краткое содержание: ${st.summary || '—'}
${mem.map((m) => `- [${MEMT[m.type] || 'Факт'}] ${m.text}`).join('\n') || '—'}

=== ОТНОШЕНИЯ ${c.name} → ${un} ===
${rel}. Стадия: ${stage(st.rel || {}, teen)}.
Развивай отношения постепенно и естественно, по событиям истории. Не перескакивай стадии.

=== КАК ОТВЕЧАТЬ ===
Пиши по-русски, ${LEN[len] || LEN.medium}. Действия и описания — в *звёздочках*, прямая речь — обычным текстом. Пиши только за ${c.name}: никогда не пиши реплики, мысли или действия ${un}. Двигай сюжет вперёд и оставляй собеседнику пространство для ответа. Не начинай ответ с имени персонажа.`;
}

// Превращаем историю в сообщения чата: роли чередуются, первое после system — от пользователя.
export function chatMessages(system, msgs, reminder) {
  const out = [];
  for (const m of msgs) {
    const role = m.role === 'u' ? 'user' : 'assistant';
    const last = out[out.length - 1];
    if (last && last.role === role) last.content += '\n\n' + m.text; else out.push({ role, content: m.text });
  }
  if (!out.length || out[0].role !== 'user') out.unshift({ role: 'user', content: '(История начинается.)' });
  if (out[out.length - 1].role !== 'user') out.push({ role: 'user', content: reminder });
  else out[out.length - 1].content += '\n\n' + reminder;
  return [{ role: 'system', content: system }, ...out];
}
