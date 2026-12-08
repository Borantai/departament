// Замечания на станциях, добавленные с сайта, и фото к ним.
// Замечания из отчётов зашиты в _stations.js; здесь храним их новый статус, фото и историю (ext),
// а новые замечания — целиком (items). Всё видно только вошедшим; фото отдаются через эту функцию.
import {
  HttpError, json, handle, str, body, readJSON, mutate, NOCHANGE, auth, uid, today, nowIso,
  notify, putFile, getFile, delFiles, MAX_FILE, isBoss,
} from './_lib.js';
import DATA from './_stations.js';

const PROBLEMS = 'data/problems.json';
const DEF = () => ({ items: [], ext: {}, rounds: [] });
const STATUSES = ['open', 'work', 'done'];
const CATS = Object.keys(DATA.categories);
const STATIC = new Set(DATA.stations.flatMap((s) => (s.problems || []).map((p) => p.id)));
const STATION_IDS = new Set(DATA.stations.map((s) => s.id));
const PHOTO = /^image\/(jpeg|png|webp)$/;
const MAX_PHOTOS = 20;
const num = (v) => (Number.isFinite(+v) ? Math.round(+v * 10) / 10 : null);

// Запись, к которой добавляют статус/фото: новое замечание или «дополнение» замечания из отчёта.
function recOf(d, id, create) {
  const it = d.items.find((x) => x.id === id);
  if (it) return it;
  if (!STATIC.has(id)) throw new HttpError(404, 'notfound');
  if (!d.ext[id] && create) d.ext[id] = { photos: [], history: [] };
  return d.ext[id] || null;
}

export const GET = handle(async (req) => {
  await auth(req);
  const url = new URL(req.url);
  const { data } = await readJSON(PROBLEMS, DEF);
  const ph = url.searchParams.get('photo');
  if (ph) {
    const id = url.searchParams.get('id');
    const rec = data.items.find((x) => x.id === id) || data.ext[id];
    const f = rec && (rec.photos || []).find((x) => x.id === ph);
    if (!f) throw new HttpError(404, 'notfound');
    const r = await getFile(f.path);
    if (!r || r.statusCode !== 200) throw new HttpError(404, 'notfound');
    return new Response(r.stream, {
      headers: {
        'content-type': PHOTO.test(f.type) ? f.type : 'application/octet-stream',
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, max-age=86400',
      },
    });
  }
  return json(data);
});

export const POST = handle(async (req) => {
  const { me, users } = await auth(req);
  const url = new URL(req.url);

  // Фото: тело запроса — сама картинка (браузер уже сжал её).
  if (url.searchParams.get('action') === 'photo') {
    const id = str(url.searchParams.get('id'), 80);
    const type = str((req.headers.get('content-type') || '').split(';')[0], 60).toLowerCase();
    if (!PHOTO.test(type)) throw new HttpError(400, 'bad');
    if (Number(req.headers.get('content-length') || 0) > MAX_FILE) throw new HttpError(413, 'toolarge');
    const buf = Buffer.from(await req.arrayBuffer());
    if (!buf.length) throw new HttpError(400, 'bad');
    if (buf.length > MAX_FILE) throw new HttpError(413, 'toolarge');
    const { data: cur } = await readJSON(PROBLEMS, DEF);
    const pre = cur.items.find((x) => x.id === id) || cur.ext[id];
    if (!pre && !STATIC.has(id)) throw new HttpError(404, 'notfound');
    if ((pre?.photos || []).length >= MAX_PHOTOS) throw new HttpError(400, 'toomany');
    const pid = uid();
    const path = `problems/${id}/${pid}`;
    await putFile(path, buf, type);
    const kind = url.searchParams.get('kind') === 'after' ? 'after' : 'before'; // фото «до» или «после» устранения
    const meta = { id: pid, kind, type, size: buf.length, uid: me.id, by: me.name, date: nowIso(), path };
    try {
      const data = await mutate(PROBLEMS, DEF, (d) => {
        const rec = recOf(d, id, true);
        if ((rec.photos ||= []).length >= MAX_PHOTOS) throw new HttpError(400, 'toomany');
        rec.photos.push(meta);
      });
      return json(data);
    } catch (e) {
      await delFiles([path]);
      throw e;
    }
  }

  const b = await body(req);
  const notes = [];
  let removed = [];
  let created = null;
  const data = await mutate(PROBLEMS, DEF, (d) => {
    notes.length = 0; removed = []; created = null;

    if (b.action === 'add') {
      const st = Number(b.st);
      const title = str(b.title, 200);
      if (!STATION_IDS.has(st) || !title) throw new HttpError(400, 'bad');
      const id = /^u-[\w-]{8,64}$/.test(b.id || '') ? b.id : 'u-' + uid();
      if (d.items.some((x) => x.id === id)) return NOCHANGE; // повторная отправка формы
      created = {
        id, st, level: str(b.level, 30), sheet: Number(b.sheet) || null,
        px: num(b.px), py: num(b.py), rn: str(b.rn, 12) || null,
        category: CATS.includes(b.category) ? b.category : 'other',
        title, description: str(b.description, 3000), location: str(b.location, 300),
        status: 'open', opened: today(), uid: me.id, by: me.name,
        photos: [], history: [{ date: nowIso(), by: me.name, uid: me.id, status: 'open', note: 'Замечание добавлено' }],
      };
      d.items.push(created);
      const st0 = DATA.stations.find((s) => s.id === st);
      for (const u of users) {
        if (u.id !== me.id && u.status === 'active' && isBoss(u)) {
          notes.push({ to: u.id, text: `${me.name}: новое замечание на станции ${st} «${st0.name}» — ${title}` });
        }
      }
      return;
    }

    // Обход станции по чек-листу: пункты ✓/✗, у ✗ — ссылка на созданное замечание
    if (b.action === 'round') {
      const st = Number(b.st);
      if (!STATION_IDS.has(st) || !Array.isArray(b.items) || !b.items.length || b.items.length > 60) throw new HttpError(400, 'bad');
      const items = b.items.map((x) => ({
        k: str(x.k, 30), name: str(x.name, 200), ok: x.ok === true ? true : x.ok === false ? false : null,
        note: str(x.note, 1000), pid: str(x.pid, 80) || null,
      }));
      (d.rounds ||= []).unshift({
        id: uid(), st, date: nowIso(), uid: me.id, by: me.name, items,
        ok: items.filter((x) => x.ok === true).length, bad: items.filter((x) => x.ok === false).length,
      });
      d.rounds.splice(2000);
      return;
    }

    const id = str(b.id, 80);
    if (b.action === 'status') {
      if (!STATUSES.includes(b.status)) throw new HttpError(400, 'bad');
      const note = str(b.note, 1000);
      const it = d.items.find((x) => x.id === id);
      const rec = recOf(d, id, true);
      const was = it ? it.status : rec.status;
      if (was === b.status && !note) return NOCHANGE;
      if (it) it.status = b.status; else rec.status = b.status;
      (rec.history ||= []).push({ date: nowIso(), by: me.name, uid: me.id, status: b.status, note });
      if (it && it.uid !== me.id) notes.push({ to: it.uid, text: `${me.name} изменил(а) статус вашего замечания «${it.title}»` });
    } else if (b.action === 'link') {
      // замечание → задание (задание уже создано через /api/works)
      if (!isBoss(me)) throw new HttpError(403, 'forbidden');
      const rec = recOf(d, id, true);
      rec.workId = str(b.workId, 80) || null;
      (rec.history ||= []).push({ date: nowIso(), by: me.name, uid: me.id, note: 'Поставлено задание' });
    } else if (b.action === 'delphoto') {
      const rec = recOf(d, id, false);
      const i = rec ? (rec.photos || []).findIndex((x) => x.id === b.photo) : -1;
      if (i < 0) return NOCHANGE;
      if (rec.photos[i].uid !== me.id && me.role !== 'admin') throw new HttpError(403, 'forbidden');
      removed = [rec.photos[i].path];
      rec.photos.splice(i, 1);
    } else if (b.action === 'delete') {
      const i = d.items.findIndex((x) => x.id === id);
      if (i < 0) throw new HttpError(404, 'notfound');
      if (d.items[i].uid !== me.id && me.role !== 'admin') throw new HttpError(403, 'forbidden');
      removed = (d.items[i].photos || []).map((x) => x.path);
      d.items.splice(i, 1);
    } else {
      throw new HttpError(400, 'bad');
    }
  });
  await delFiles(removed);
  await notify(notes);
  return json({ ...data, created: created?.id || null });
});
