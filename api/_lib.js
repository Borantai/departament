// Общие функции API. Файл с «_» в начале Vercel не превращает в адрес.
import { get, put, del, head, BlobPreconditionFailedError, BlobNotFoundError } from '@vercel/blob';
import { createHmac, randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';

const scryptP = promisify(scrypt);

export const WORKS = 'data/works.json';
export const USERS = 'data/users.json';
export const NOTIFS = 'data/notifs.json';
export const AUDIT = 'data/audit.json'; // журнал заявок и действий с аккаунтами — видят только администраторы
const SECRET_PATH = 'data/secret.json';
export const MAX_FILE = 4 * 1024 * 1024; // предел тела запроса функции Vercel — 4,5 МБ

export class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

export const json = (d, s = 200, headers = {}) =>
  new Response(JSON.stringify(d), {
    status: s,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

// Обёртка: понятные коды ошибок вместо падения функции.
export const handle = (fn) => async (req) => {
  try {
    return await fn(req);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.code }, e.status);
    console.error(e);
    return json({ error: 'storage' }, 503);
  }
};

export const str = (v, n = 300) => String(v ?? '').trim().slice(0, n);
export const today = () => new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10); // Астана UTC+5
export const nowIso = () => new Date().toISOString();
export const okDate = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '');
export const uid = () => crypto.randomUUID();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function body(req) {
  try { return await req.json(); } catch { throw new HttpError(400, 'bad'); }
}

// ---------- хранилище ----------
// def — функция, возвращающая значение по умолчанию (новый объект на каждую попытку).
// Сбой чтения пробрасывается: нельзя принять его за пустые данные и затереть файл.
export async function readJSON(path, def) {
  const r = await get(path, { access: 'private', useCache: false });
  if (!r) return { data: def(), etag: null };
  if (r.statusCode !== 200) throw new Error('blob read ' + r.statusCode);
  return { data: JSON.parse(await new Response(r.stream).text()), etag: r.blob.etag };
}

async function writeJSON(path, data, etag) {
  await put(path, JSON.stringify(data), {
    access: 'private',
    addRandomSuffix: false,
    contentType: 'application/json',
    // Записать, только если файл не менялся с момента чтения (или его ещё никто не создал).
    ...(etag ? { ifMatch: etag } : { allowOverwrite: false }),
  });
}

export const NOCHANGE = Symbol('nochange');

// Прочитать → изменить → записать; при одновременной записи перечитать и повторить.
// Для записи «версию» файла (etag) берём из API хранилища (head), а не из заголовка ответа
// при чтении: CDN может сжать ответ и изменить etag, и тогда запись с проверкой версии
// всегда отклоняется («Сейчас сохраняют несколько человек»). Содержимое сверяем с той же версией.
const normTag = (e) => String(e || '').replace(/^W\//, '').replace(/-(gzip|br|zstd)"$/, '"');
async function readForWrite(path, def) {
  let h = null;
  try { h = await head(path); } catch (e) { if (!(e instanceof BlobNotFoundError)) throw e; }
  const r = await get(path, { access: 'private', useCache: false, headers: { 'accept-encoding': 'identity' } });
  if (!h && !r) return { data: def(), etag: null };
  if (!h || !r) return null; // файл только что создали/удалили — перечитать
  if (r.statusCode !== 200) throw new Error('blob read ' + r.statusCode);
  const text = await new Response(r.stream).text();
  const same = normTag(r.blob.etag) === normTag(h.etag)
    || Math.floor(r.blob.uploadedAt.getTime() / 1000) === Math.floor(h.uploadedAt.getTime() / 1000);
  if (!same) return null; // прочитали другую версию, чем показал head — перечитать
  return { data: JSON.parse(text), etag: h.etag };
}

export async function mutate(path, def, fn) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const cur = await readForWrite(path, def);
    if (!cur) { await sleep(100 + 150 * attempt); continue; }
    if ((await fn(cur.data)) === NOCHANGE) return cur.data;
    try {
      await writeJSON(path, cur.data, cur.etag);
      if (path === WORKS || path === USERS) backup(path, cur.data);
      await bumpVer();
      await ping(path.split('/').pop().replace('.json', ''));
      return cur.data;
    } catch (e) {
      if (e instanceof BlobPreconditionFailedError || !cur.etag) {
        console.error('mutate retry', path, attempt, e?.name, e?.message);
        await sleep(50 + Math.random() * 150 * (attempt + 1));
        continue;
      }
      throw e;
    }
  }
  throw new HttpError(409, 'busy');
}

// Метка «когда что-то менялось». Браузеры раз в 15 с читают только её (один маленький запрос)
// и скачивают все данные, лишь когда метка изменилась. В метке нет никаких данных.
const VER = 'data/ver.json';
async function bumpVer() {
  try {
    await put(VER, JSON.stringify({ v: Date.now() }), {
      access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json',
    });
  } catch (e) {
    console.error('ver', e?.message);
  }
}
export const readVer = async () => (await readJSON(VER, () => ({ v: 0 }))).data.v || 0;

// Резервная копия: последнее состояние каждого дня. Сбой копии не мешает сохранению.
function backup(path, data) {
  const name = path.split('/').pop().replace('.json', '');
  put(`backup/${name}-${today()}.json`, JSON.stringify(data), {
    access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json',
  }).catch(() => {});
}

export const putFile = (path, buf, type) =>
  put(path, buf, { access: 'private', addRandomSuffix: false, contentType: type });
export const getFile = (path) => get(path, { access: 'private' });
export const delFiles = (paths) => (paths.length ? del(paths).catch(() => {}) : Promise.resolve());

// ---------- пароли и сессии ----------
// Секрет для подписи сессий создаётся сам при первом запуске и лежит в закрытом хранилище.
let SECRET;
async function secret() {
  if (SECRET) return SECRET;
  for (let i = 0; i < 4; i++) {
    const cur = await readJSON(SECRET_PATH, () => null);
    if (cur.data && cur.data.k) return (SECRET = cur.data.k);
    const k = randomBytes(32).toString('hex');
    try { await writeJSON(SECRET_PATH, { k }, null); return (SECRET = k); } catch { await sleep(100); }
  }
  throw new Error('secret');
}

const sha = (v) => createHash('sha256').update(String(v)).digest();
export const safeEq = (a, b) => timingSafeEqual(sha(a), sha(b));

export async function hashPw(pw) {
  const salt = randomBytes(16).toString('hex');
  return { salt, h: (await scryptP(String(pw), salt, 64)).toString('hex') };
}
export async function checkPw(pw, rec) {
  if (!rec || !rec.salt) return false;
  const h = await scryptP(String(pw), rec.salt, 64);
  const want = Buffer.from(rec.h, 'hex');
  return want.length === h.length && timingSafeEqual(h, want);
}

const DAYS30 = 30 * 864e5;
export async function makeToken(u) {
  const p = Buffer.from(JSON.stringify({ u: u.id, v: u.tv || 0, e: Date.now() + DAYS30 })).toString('base64url');
  return p + '.' + createHmac('sha256', await secret()).update(p).digest('base64url');
}
async function readToken(t) {
  if (!t || !t.includes('.')) return null;
  const [p, s] = t.split('.');
  const want = createHmac('sha256', await secret()).update(p).digest('base64url');
  if (!s || s.length !== want.length || !timingSafeEqual(Buffer.from(s), Buffer.from(want))) return null;
  try {
    const d = JSON.parse(Buffer.from(p, 'base64url').toString());
    return d.e > Date.now() ? d : null;
  } catch { return null; }
}
export const sessionCookie = (token, maxAgeSec = DAYS30 / 1000) =>
  `sid=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSec}`;

function cookieVal(req, name) {
  const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : '';
}

// Текущий пользователь. Только одобренные и не заблокированные; смена пароля/блокировка
// увеличивает tv и тем самым выкидывает старые сессии.
export async function auth(req) {
  const t = await readToken(cookieVal(req, 'sid'));
  if (!t) throw new HttpError(401, 'auth');
  const { data: users } = await readJSON(USERS, () => []);
  const me = users.find((u) => u.id === t.u);
  if (!me || me.status !== 'active' || (me.tv || 0) !== t.v) throw new HttpError(401, 'auth');
  return { me, users };
}

export const ROLES = ['employee', 'manager', 'admin'];
export const isBoss = (u) => u.role === 'admin' || u.role === 'manager';
export const pub = (u) => ({ id: u.id, name: u.name, pos: u.pos || '', unit: u.unit || '', role: u.role });
export const self = (u) => ({ ...pub(u), login: u.login, phone: u.phone || '', about: u.about || '', av: u.av || 0 });

// Уведомления: [{ to, text, workId }]. Сбой уведомления не ломает основное действие.
export async function notify(list) {
  list = list.filter((n) => n && n.to);
  if (!list.length) return;
  try {
    await mutate(NOTIFS, () => ({}), (d) => {
      for (const n of list) {
        const arr = (d[n.to] ||= []);
        arr.unshift({ id: uid(), date: nowIso(), text: str(n.text, 300), workId: n.workId || null, read: false });
        d[n.to] = arr.slice(0, 100);
      }
    });
  } catch (e) {
    console.error('notify', e);
  }
}

// Журнал заявок: кто зарегистрировался, кто одобрил/отклонил/заблокировал. Сбой записи не ломает действие.
export async function logEvent(e) {
  try {
    await mutate(AUDIT, () => [], (list) => {
      list.unshift({ id: uid(), date: nowIso(), ...e });
      list.splice(1000);
    });
  } catch (x) {
    console.error('audit', x);
  }
}

// Мгновенные обновления через Ably (ключ ABLY_API_KEY в настройках Vercel).
// В канал уходит только название изменённого раздела, без данных: браузеры сами
// перечитывают их через наш API с проверкой входа. Нет ключа — работает опрос раз в 30 с.
const ABLY = process.env.ABLY_API_KEY || '';
const LIVE_CH = 'reestr-live';
const ablyAuth = () => 'Basic ' + Buffer.from(ABLY).toString('base64');

export async function ping(kind) {
  if (!ABLY) return;
  try {
    await fetch(`https://rest.ably.io/channels/${LIVE_CH}/messages`, {
      method: 'POST',
      headers: { authorization: ablyAuth(), 'content-type': 'application/json' },
      body: JSON.stringify({ name: kind, data: '1' }),
      signal: AbortSignal.timeout(1500),
    });
  } catch (e) {
    console.error('ably ping', e?.message);
  }
}

// Временный токен для браузера: только подписка на канал, живёт час.
export async function liveToken(me) {
  if (!ABLY) return { token: null };
  const keyName = ABLY.split(':')[0];
  try {
    const r = await fetch(`https://rest.ably.io/keys/${encodeURIComponent(keyName)}/requestToken`, {
      method: 'POST',
      headers: { authorization: ablyAuth(), 'content-type': 'application/json' },
      body: JSON.stringify({
        keyName, timestamp: Date.now(), ttl: 3600e3, clientId: me.id,
        capability: JSON.stringify({ [LIVE_CH]: ['subscribe'] }),
      }),
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) { console.error('ably token', r.status, await r.text()); return { token: null }; }
    const d = await r.json();
    return { token: d.token, expires: d.expires, ch: LIVE_CH };
  } catch (e) {
    console.error('ably token', e?.message);
    return { token: null };
  }
}
