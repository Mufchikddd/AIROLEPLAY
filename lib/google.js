// Проверка входа через Google (Google Identity Services): сервер проверяет подпись ID-токена
// по открытым ключам Google, адресата (наш Client ID), срок действия и подтверждённую почту.
import { createPublicKey, createVerify } from 'node:crypto';

const CERTS = process.env.GOOGLE_CERTS_URL || 'https://www.googleapis.com/oauth2/v3/certs';
let cache = { keys: null, exp: 0 };

async function keys(force) {
  if (!force && cache.keys && Date.now() < cache.exp) return cache.keys;
  const r = await fetch(CERTS);
  if (!r.ok) throw new Error('Не удалось получить ключи Google');
  const j = await r.json();
  const m = (r.headers.get('cache-control') || '').match(/max-age=(\d+)/);
  cache = { keys: j.keys || [], exp: Date.now() + (m ? +m[1] * 1000 : 3600e3) };
  return cache.keys;
}
const b64 = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export async function verifyGoogle(token, clientId) {
  if (!clientId) throw new Error('Вход через Google не настроен (нет GOOGLE_CLIENT_ID)');
  const [h, p, sig] = String(token || '').split('.');
  if (!h || !p || !sig) throw new Error('Неверный токен Google');
  let head, pay;
  try { head = JSON.parse(b64(h)); pay = JSON.parse(b64(p)); } catch { throw new Error('Неверный токен Google'); }
  if (head.alg !== 'RS256') throw new Error('Неверный алгоритм токена');
  let k = (await keys()).find((x) => x.kid === head.kid);
  if (!k) k = (await keys(true)).find((x) => x.kid === head.kid);
  if (!k) throw new Error('Ключ Google не найден');
  const v = createVerify('RSA-SHA256'); v.update(h + '.' + p);
  if (!v.verify(createPublicKey({ key: k, format: 'jwk' }), b64(sig))) throw new Error('Подпись токена Google неверна');
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(pay.iss)) throw new Error('Токен выдан не Google');
  if (pay.aud !== clientId) throw new Error('Токен выдан для другого приложения');
  if (!pay.exp || pay.exp * 1000 < Date.now() - 60_000) throw new Error('Срок действия входа истёк, попробуйте ещё раз');
  if (!pay.email || pay.email_verified === false || pay.email_verified === 'false') throw new Error('Почта Google не подтверждена');
  return { sub: String(pay.sub), email: String(pay.email).toLowerCase(), name: String(pay.name || '').slice(0, 60), picture: /^https:\/\//.test(pay.picture || '') ? pay.picture : '' };
}
