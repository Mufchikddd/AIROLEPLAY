// Хранилище в памяти процесса — для локального запуска без базы данных.
// Данные пропадают при перезапуске сервера. На Vercel используйте DATABASE_URL (Neon).
const D = { cfg: null, users: new Map(), chars: new Map(), unis: new Map(), personas: new Map(), stories: new Map(), msgs: new Map(), mem: new Map(), usage: new Map(), reports: new Map(), queue: new Map(), media: new Map() };
const clone = (o) => (o == null ? o : JSON.parse(JSON.stringify(o)));

export async function ensure() {}
export async function getCfg() { return clone(D.cfg); }
export async function setCfg(d) { D.cfg = clone(d); }
export async function getUser(id) { return clone(D.users.get(id) || null); }
export async function putUser(id, data) { const old = D.users.get(id); D.users.set(id, { ...clone(data), id, created: old?.created || Date.now() }); }

export async function findUserByGoogle(sub) { const u = [...D.users.values()].find((x) => x.google === sub); return clone(u || null); }
export async function findUserByEmail(email) { const e = [...D.users.entries()].find(([, x]) => (x.email || '').toLowerCase() === email); return e ? clone({ ...e[1], id: e[0] }) : null; }
export async function findAccountByHandle(v) { const e = [...D.users.entries()].find(([, x]) => (x.google || x.pw) && ((x.name || '').toLowerCase() === v || (x.nick || '').toLowerCase() === v)); return e ? clone({ ...e[1], id: e[0] }) : null; }
export async function moveUserData(from, to) { for (const s of D.stories.values()) if (s.userId === from) s.userId = to; for (const p of D.personas.values()) if (p._u === from) p._u = to; }

const pubChar = (c) => c.public && !c.draft && c.status === 'ok';
export async function listChars(all) { return [...D.chars.values()].filter((c) => all || pubChar(c)).sort((a, b) => b.created - a.created).map(clone); }
export async function listCharsBy(owner) { return [...D.chars.values()].filter((c) => c.owner === owner).sort((a, b) => b.created - a.created).map(clone); }
export async function getChar(id) { return clone(D.chars.get(id) || null); }
export async function putChar(c) { const old = D.chars.get(c.id); D.chars.set(c.id, { public: true, draft: false, status: 'ok', ...clone(c), chats: old?.chats ?? c.chats ?? 0, created: old?.created ?? c.created ?? Date.now() }); }
export async function delChar(id) { D.chars.delete(id); }
export async function incLikes(id, d) { const c = D.chars.get(id); if (c) c.likes = Math.max(0, (c.likes || 0) + d); }
export async function incChats(id) { const c = D.chars.get(id); if (c) c.chats = (c.chats || 0) + 1; }

export async function listUnis(all) { return [...D.unis.values()].filter((u) => all || (u.public && u.status === 'ok')).sort((a, b) => b.created - a.created).map(clone); }
export async function listUnisBy(owner) { return [...D.unis.values()].filter((u) => u.owner === owner).sort((a, b) => b.created - a.created).map(clone); }
export async function getUni(id) { return clone(D.unis.get(id) || null); }
export async function putUni(u) { const old = D.unis.get(u.id); D.unis.set(u.id, { public: true, status: 'ok', ...clone(u), created: old?.created ?? Date.now() }); }
export async function delUni(id) { D.unis.delete(id); }

export async function listPersonas(uid) { return [...D.personas.values()].filter((p) => p._u === uid).map(({ _u, ...p }) => clone(p)); }
export async function getPersona(uid, id) { const p = D.personas.get(id); if (!p || p._u !== uid) return null; const { _u, ...r } = p; return clone(r); }
export async function putPersona(uid, p) { const old = D.personas.get(p.id); if (old && old._u !== uid) return; D.personas.set(p.id, { ...clone(p), _u: uid }); }
export async function delPersona(uid, id) { const p = D.personas.get(id); if (p && p._u === uid) D.personas.delete(id); }

const msgsOf = (sid) => [...D.msgs.values()].filter((m) => m.storyId === sid).sort((a, b) => a.t - b.t);
export async function listStories(uid) {
  return [...D.stories.values()].filter((s) => s.userId === uid).sort((a, b) => b.updated - a.updated)
    .map((s) => { const m = msgsOf(s.id); const l = m[m.length - 1]; return { ...clone(s), last: l ? { id: l.id, role: l.role, text: l.text, t: l.t } : null }; });
}
export async function getStory(uid, id) { const s = D.stories.get(id); return s && s.userId === uid ? clone(s) : null; }
export async function putStory(st) { const { last, msgs, mem, ...s } = st; const old = D.stories.get(s.id); if (old && old.userId !== s.userId) return; D.stories.set(s.id, clone(s)); }
export async function delStory(uid, id) { const s = D.stories.get(id); if (!s || s.userId !== uid) return; D.stories.delete(id); for (const [k, m] of D.msgs) if (m.storyId === id) D.msgs.delete(k); for (const [k, m] of D.mem) if (m.storyId === id) D.mem.delete(k); for (const [k, m] of D.media) if (m.storyId === id) D.media.delete(k); }

export async function listMsgs(sid, limit = 400) { return msgsOf(sid).slice(-limit).map(({ storyId, ...m }) => clone(m)); }
export async function addMsg(sid, m) { D.msgs.set(m.id, { ...clone(m), storyId: sid, edited: false }); }
export async function getMsg(id) { return clone(D.msgs.get(id) || null); }
export async function setMsg(id, text, edited = true) { const m = D.msgs.get(id); if (m) { m.text = text; m.edited = edited; } }
export async function delMsg(id) { const m = D.msgs.get(id); if (m?.img) D.media.delete(m.img); D.msgs.delete(id); }
export async function setMsgImg(id, mid) { const m = D.msgs.get(id); if (m) { if (m.img && m.img !== mid) D.media.delete(m.img); m.img = mid; } }
export async function addMedia(storyId, data) { const id = 'i_' + Math.random().toString(36).slice(2, 12); D.media.set(id, { storyId, data }); return id; }
export async function getMedia(id) { return D.media.get(id) || null; }

export async function listMem(sid) { return [...D.mem.values()].filter((m) => m.storyId === sid).sort((a, b) => a.t - b.t).map(({ storyId, ...m }) => clone(m)); }
export async function addMem(sid, m) { D.mem.set(m.id, { ...clone(m), storyId: sid }); }
export async function getMem(id) { const m = D.mem.get(id); return m ? { id, storyId: m.storyId } : null; }
export async function setMem(id, type, text) { const m = D.mem.get(id); if (m) { m.type = type; m.text = text; } }
export async function delMem(id) { D.mem.delete(id); }
export async function clearMem(sid) { for (const [k, m] of D.mem) if (m.storyId === sid) D.mem.delete(k); }

export async function getUsage(uid, day) { return clone(D.usage.get(uid + '|' + day) || { msgs: 0, tokens: 0 }); }
export async function addUsage(uid, day, msgs, tokens) { const k = uid + '|' + day; const u = D.usage.get(k) || { msgs: 0, tokens: 0, day }; u.msgs += msgs; u.tokens += tokens; D.usage.set(k, u); }
export async function addReport(uid, rep) { D.reports.set(rep.id, { ...clone(rep), userId: uid, status: 'open', t: Date.now() }); }
export async function listReports() { return [...D.reports.values()].sort((a, b) => b.t - a.t).map(clone); }
export async function setReport(id, status) { const r = D.reports.get(id); if (r) r.status = status; }
export async function stats() {
  const days = {}; for (const u of D.usage.values()) { const d = (days[u.day] ||= { day: u.day, msgs: 0, tokens: 0 }); d.msgs += u.msgs; d.tokens += u.tokens; }
  return { users: D.users.size, chars: D.chars.size, stories: D.stories.size, msgs: D.msgs.size, days: Object.values(days).sort((a, b) => (a.day < b.day ? 1 : -1)) };
}

// ---------- очередь ИИ-запросов (приоритет по тарифу) ----------
const STALE = 15000;
const score = (q, now) => q.prio + (now - q.t) / 20000; // каждые 20 с ожидания +1 уровень — бесплатные не «застревают»
export async function qJoin(id, prio) { const n = Date.now(); D.queue.set(id, { id, prio, t: n, beat: n, run: false }); }
export async function qBeat(id) { const q = D.queue.get(id); if (q) q.beat = Date.now(); }
export async function qLeave(id) { D.queue.delete(id); }
export async function qAdmit(id, slots) {
  const now = Date.now(); for (const [k, q] of D.queue) if (now - q.beat > STALE) D.queue.delete(k);
  const all = [...D.queue.values()]; const running = all.filter((q) => q.run).length; if (running >= slots) return false;
  const top = all.filter((q) => !q.run).sort((a, b) => score(b, now) - score(a, now) || a.t - b.t).slice(0, slots - running);
  if (!top.some((q) => q.id === id)) return false; D.queue.get(id).run = true; return true;
}
export async function qStats() { const now = Date.now(); const all = [...D.queue.values()].filter((q) => now - q.beat <= STALE); return { running: all.filter((q) => q.run).length, waiting: all.filter((q) => !q.run).length }; }
