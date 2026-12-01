// Локальный запуск без Vercel: node dev-server.js → http://localhost:3000
// Без DATABASE_URL данные хранятся в памяти и пропадают при перезапуске.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import handler from './api/main.js';

const PORT = process.env.PORT || 3000;
http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname.startsWith('/api/')) {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const ac = new AbortController(); res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    const r = await handler.fetch(new Request(url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body, signal: ac.signal }));
    const headers = {}; r.headers.forEach((v, k) => { if (k !== 'set-cookie') headers[k] = v; });
    const sc = r.headers.getSetCookie ? r.headers.getSetCookie() : []; if (sc.length) headers['set-cookie'] = sc;
    res.writeHead(r.status, headers); res.flushHeaders();
    if (r.body) { const rd = r.body.getReader(); for (;;) { const { value, done } = await rd.read(); if (done) break; res.write(value); } }
    return res.end();
  }
  try { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(await readFile(new URL('./index.html', import.meta.url))); }
  catch { res.writeHead(404); res.end('index.html not found'); }
}).listen(PORT, () => console.log(`AI Roleplay: http://localhost:${PORT}  (БД: ${process.env.DATABASE_URL ? 'Neon' : 'память'}, ИИ: ${process.env.NVIDIA_API_KEY ? 'NVIDIA' : 'не настроен'})`));
