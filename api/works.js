import { get, put, BlobPreconditionFailedError } from '@vercel/blob';
import { createHash, timingSafeEqual } from 'node:crypto';

const FILE = 'data/works.json';
const DIRS = ['ts', 'kp', 'lifts', 'estakada', 'vnd', 'di'];
const MAXSTAGE = { ts: 3, kp: 3, lifts: 6, estakada: 3, vnd: 3, di: 3 };

const json = (d, s = 200) =>
  new Response(JSON.stringify(d), {
    status: s,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

// Сравнение паролей за постоянное время (чтобы нельзя было подбирать по времени ответа).
const sha = (v) => createHash('sha256').update(String(v)).digest();
const same = (a, b) => timingSafeEqual(sha(a), sha(b));

function auth(req) {
  // Без паролей: всем доступно всё. Если задан EDIT_PASSWORD — смотреть можно всем,
  // менять только с паролем. Если задан и VIEW_PASSWORD — смотреть тоже по паролю.
  // keyOk: введённый пароль совпал с одним из заданных (нужно окну входа).
  const k = req.headers.get('x-key') || '';
  const E = process.env.EDIT_PASSWORD, V = process.env.VIEW_PASSWORD;
  const isE = !!E && !!k && same(k, E);
  const isV = !!V && !!k && same(k, V);
  const keyOk = isE || isV;
  if (!E || isE) return { role: 'edit', keyOk };
  if (!V || isV) return { role: 'view', keyOk };
  return { role: null, keyOk };
}

// Возвращает { list, etag }. Файла ещё нет — пустой список без etag.
// Любая другая ошибка пробрасывается: нельзя принять сбой чтения за пустой реестр,
// иначе следующее сохранение затрёт все данные.
async function load() {
  const r = await get(FILE, { access: 'private', useCache: false });
  if (!r) return { list: [], etag: null };
  if (r.statusCode !== 200) throw new Error('blob read ' + r.statusCode);
  const data = JSON.parse(await new Response(r.stream).text());
  return { list: Array.isArray(data) ? data : [], etag: r.blob.etag };
}

async function save(list, etag) {
  const body = JSON.stringify(list);
  await put(FILE, body, {
    access: 'private',
    addRandomSuffix: false,
    contentType: 'application/json',
    // Запись пройдёт, только если файл не изменился с момента чтения
    // (а если его не было — только если его никто не успел создать).
    ...(etag ? { ifMatch: etag } : { allowOverwrite: false }),
  });
  // Резервная копия: последнее состояние каждого дня. Сбой копии не мешает сохранению.
  put(`backup/works-${today()}.json`, body, {
    access: 'private',
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: 'application/json',
  }).catch(() => {});
}

const s = (v, n = 300) => String(v ?? '').trim().slice(0, n);
const today = () => new Date(Date.now() + 5 * 3600e3).toISOString().slice(0, 10); // Астана UTC+5
const okDate = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '');

// Применяет изменение к свежим данным; если кто-то успел записать раньше — перечитывает и повторяет.
function apply(list, b) {
  const by = s(b.by, 80);
  if (b.action === 'add') {
    const dir = DIRS.includes(b.dir) ? b.dir : null;
    const title = s(b.title, 200);
    if (!dir || !title) return 400;
    // Повторная отправка той же формы (id задаёт браузер) не создаёт дубль.
    const id = /^[\w-]{8,64}$/.test(b.id || '') ? b.id : crypto.randomUUID();
    if (list.some((x) => x.id === id)) return 0;
    list.push({
      id, dir, title,
      object: s(b.object, 150), owner: s(b.owner, 120), due: okDate(s(b.due, 10)),
      desc: s(b.desc, 2000), stage: 0, created: today(), updated: today(),
      history: [{ date: today(), stage: 0, by, note: 'Работа внесена' }],
    });
  } else if (b.action === 'update') {
    const w = list.find((x) => x.id === b.id);
    if (!w) return 404;
    const stage = Math.max(0, Math.min(MAXSTAGE[w.dir] ?? 0, Number(b.stage) || 0));
    w.stage = stage;
    w.updated = today();
    w.history = [...(w.history || []), { date: today(), stage, by, note: s(b.note, 1000) }];
  } else if (b.action === 'delete') {
    const i = list.findIndex((x) => x.id === b.id);
    if (i < 0) return 0;
    list.splice(i, 1);
  } else {
    return 400;
  }
  return 200;
}

export async function GET(req) {
  const a = auth(req);
  if (!a.role) return json({ error: 'auth' }, 401);
  try {
    return json({ role: a.role, keyOk: a.keyOk, works: (await load()).list });
  } catch {
    return json({ error: 'storage' }, 503);
  }
}

export async function POST(req) {
  const a = auth(req);
  if (a.role !== 'edit') return json({ error: 'auth' }, 401);
  let b;
  try { b = await req.json(); } catch { return json({ error: 'bad' }, 400); }
  for (let attempt = 0; attempt < 6; attempt++) {
    let cur;
    try { cur = await load(); } catch { return json({ error: 'storage' }, 503); }
    const code = apply(cur.list, b);
    if (code === 400) return json({ error: 'bad' }, 400);
    if (code === 404) return json({ error: 'notfound', works: cur.list }, 404);
    if (code === 0) return json({ role: 'edit', keyOk: a.keyOk, works: cur.list }); // менять нечего
    try {
      await save(cur.list, cur.etag);
      return json({ role: 'edit', keyOk: a.keyOk, works: cur.list });
    } catch (e) {
      // Конфликт: файл изменили (или создали) между чтением и записью — перечитываем и повторяем.
      if (e instanceof BlobPreconditionFailedError || !cur.etag) {
        await new Promise((r) => setTimeout(r, 50 + Math.random() * 150 * (attempt + 1)));
        continue;
      }
      return json({ error: 'storage' }, 503);
    }
  }
  return json({ error: 'busy' }, 409);
}
