// Замечания на станциях, добавленные с сайта, и фото к ним.
// Замечания из отчётов зашиты в _stations.js; здесь храним их новый статус, фото и историю (ext),
// а новые замечания — целиком (items). Всё видно только вошедшим; фото отдаются через эту функцию.
import {
  HttpError, json, handle, str, body, readJSON, mutate, NOCHANGE, auth, uid, today, nowIso,
  notify, putFile, getFile, delFiles, MAX_FILE, isBoss,
} from './_lib.js';
import DATA from './_stations.js';
import { randomBytes } from 'node:crypto';

const PROBLEMS = 'data/problems.json';
const DEF = () => ({ items: [], ext: {}, rounds: [], shares: [], sched: {} });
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

// ---------- ссылка для подрядчика ----------
// Руководитель создаёт ссылку на одно замечание. По ней без входа видно только это замечание;
// можно добавить фото «после» и отметить «Устранено». Ссылка живёт до срока или до отзыва.
const SHARE_RE = /^[\w-]{24,64}$/;
function shareOf(d, t) {
  if (!SHARE_RE.test(t || '')) throw new HttpError(404, 'notfound');
  const sh = (d.shares || []).find((x) => x.t === t);
  if (!sh) throw new HttpError(404, 'notfound');
  if (Date.parse(sh.exp) < Date.now()) throw new HttpError(410, 'expired');
  return sh;
}
// Замечание целиком (из отчёта + дополнения или новое с сайта)
function fullOf(d, id) {
  const it = d.items.find((x) => x.id === id);
  if (it) return it;
  for (const s of DATA.stations) {
    const p = (s.problems || []).find((x) => x.id === id);
    if (p) { const x = d.ext[id] || {}; return { ...p, st: s.id, status: x.status || p.status, photos: x.photos || [], history: x.history || [] }; }
  }
  throw new HttpError(404, 'notfound');
}
function sharedView(d, sh) {
  const p = fullOf(d, sh.id);
  const s = DATA.stations.find((x) => x.id === p.st);
  const lvl = (DATA.levelTemplates[s.layout] || []).find((l) => l.id === p.level);
  return {
    st: s.id, stName: s.name, level: lvl ? lvl.name : '', title: p.title, description: p.description || '',
    location: p.location || '', category: DATA.categories[p.category] || '', status: p.status,
    statusName: DATA.statuses[p.status]?.name || p.status, opened: p.opened || '', exp: sh.exp, by: sh.by,
    photos: (p.photos || []).map((f) => ({ id: f.id, kind: f.kind || 'before', date: f.date, by: f.by })),
    history: (p.history || []).slice(-8).map((h) => ({ date: h.date, by: h.by, status: h.status || null, note: h.note || '' })),
  };
}
const photoResponse = async (f) => {
  const r = await getFile(f.path);
  if (!r || r.statusCode !== 200) throw new HttpError(404, 'notfound');
  return new Response(r.stream, {
    headers: {
      'content-type': PHOTO.test(f.type) ? f.type : 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=86400',
    },
  });
};
async function readPhoto(req, check) {
  const type = str((req.headers.get('content-type') || '').split(';')[0], 60).toLowerCase();
  if (!PHOTO.test(type)) throw new HttpError(400, 'bad');
  if (Number(req.headers.get('content-length') || 0) > MAX_FILE) throw new HttpError(413, 'toolarge');
  const buf = Buffer.from(await req.arrayBuffer());
  if (!buf.length) throw new HttpError(400, 'bad');
  if (buf.length > MAX_FILE) throw new HttpError(413, 'toolarge');
  return { buf, type };
}
async function addPhoto(id, buf, type, kind, who) {
  const { data: cur } = await readJSON(PROBLEMS, DEF);
  const pre = cur.items.find((x) => x.id === id) || cur.ext[id];
  if (!pre && !STATIC.has(id)) throw new HttpError(404, 'notfound');
  if ((pre?.photos || []).length >= MAX_PHOTOS) throw new HttpError(400, 'toomany');
  const pid = uid();
  const path = `problems/${id}/${pid}`;
  await putFile(path, buf, type);
  const meta = { id: pid, kind, type, size: buf.length, ...who, date: nowIso(), path };
  try {
    return await mutate(PROBLEMS, DEF, (d) => {
      const rec = recOf(d, id, true);
      if ((rec.photos ||= []).length >= MAX_PHOTOS) throw new HttpError(400, 'toomany');
      rec.photos.push(meta);
    });
  } catch (e) {
    await delFiles([path]);
    throw e;
  }
}

// Без входа: только по действующей ссылке и только своё замечание
async function sharedGet(url) {
  const { data } = await readJSON(PROBLEMS, DEF);
  const sh = shareOf(data, url.searchParams.get('share'));
  const ph = url.searchParams.get('photo');
  if (ph) {
    const rec = data.items.find((x) => x.id === sh.id) || data.ext[sh.id];
    const f = rec && (rec.photos || []).find((x) => x.id === ph);
    if (!f) throw new HttpError(404, 'notfound');
    return photoResponse(f);
  }
  return json(sharedView(data, sh));
}
async function sharedPost(req, url) {
  const t = url.searchParams.get('share');
  const who = (v) => str(v, 80) || 'Подрядчик';
  if (url.searchParams.get('action') === 'photo') {
    const { data: cur } = await readJSON(PROBLEMS, DEF);
    const sh = shareOf(cur, t);
    const { buf, type } = await readPhoto(req);
    const name = who(url.searchParams.get('who'));
    const data = await addPhoto(sh.id, buf, type, 'after', { uid: 'share:' + sh.t.slice(0, 8), by: name + ' (по ссылке)' });
    return json(sharedView(data, shareOf(data, t)));
  }
  const b = await body(req);
  if (b.action !== 'done') throw new HttpError(400, 'bad');
  const notes = [];
  const data = await mutate(PROBLEMS, DEF, (d) => {
    notes.length = 0;
    const sh = shareOf(d, t);
    const it = d.items.find((x) => x.id === sh.id);
    const rec = recOf(d, sh.id, true);
    const was = it ? it.status : (rec.status || fullOf(d, sh.id).status);
    const note = str(b.note, 1000);
    if (was === 'done' && !note) return NOCHANGE;
    if (it) it.status = 'done'; else rec.status = 'done';
    const by = who(b.who) + ' (по ссылке)';
    (rec.history ||= []).push({ date: nowIso(), by, uid: 'share:' + sh.t.slice(0, 8), status: 'done', note });
    const title = fullOf(d, sh.id).title;
    for (const to of new Set([sh.uid, it?.uid].filter(Boolean))) notes.push({ to, text: `${by}: замечание «${title}» отмечено устранённым` });
  });
  await notify(notes);
  return json(sharedView(data, shareOf(data, t)));
}

// ---------- график обходов: напоминание в день, когда обход пора делать ----------
const DAY = 864e5;
export function dueOf(d, st) {
  const sc = (d.sched || {})[st];
  if (!sc || !sc.days) return null;
  const last = (d.rounds || []).find((r) => r.st === st);
  const from = last ? Date.parse(last.date) : Date.parse(sc.date);
  return new Date(from + sc.days * DAY).toISOString();
}
let lastCheck = 0;
export async function remindRounds() {
  if (Date.now() - lastCheck < 10 * 60e3) return; // не чаще раза в 10 минут на экземпляр функции
  lastCheck = Date.now();
  try {
    const { data } = await readJSON(PROBLEMS, DEF);
    const due = Object.keys(data.sched || {}).map(Number)
      .filter((st) => { const at = dueOf(data, st); return at && Date.parse(at) <= Date.now() && (data.reminded || {})[st] !== at; });
    if (!due.length) return;
    const notes = [];
    await mutate(PROBLEMS, DEF, (d) => {
      notes.length = 0;
      let changed = false;
      for (const st of due) {
        const at = dueOf(d, st);
        if (!at || Date.parse(at) > Date.now() || (d.reminded ||= {})[st] === at) continue;
        d.reminded[st] = at; changed = true;
        const sc = d.sched[st], s = DATA.stations.find((x) => x.id === st);
        for (const to of new Set([sc.resp, sc.uid].filter(Boolean))) notes.push({ to, text: `Пора сделать обход станции ${st} «${s.name}» (график: раз в ${sc.days} дн.)` });
      }
      if (!changed) return NOCHANGE;
    });
    await notify(notes);
  } catch (e) {
    console.error('remind', e?.message);
  }
}

export const GET = handle(async (req) => {
  const url = new URL(req.url);
  if (url.searchParams.has('share')) return sharedGet(url);
  const { me } = await auth(req);
  const { data } = await readJSON(PROBLEMS, DEF);
  const ph = url.searchParams.get('photo');
  if (ph) {
    const id = url.searchParams.get('id');
    const rec = data.items.find((x) => x.id === id) || data.ext[id];
    const f = rec && (rec.photos || []).find((x) => x.id === ph);
    if (!f) throw new HttpError(404, 'notfound');
    return photoResponse(f);
  }
  return json(forUser(data, me));
});
// Ссылки подрядчикам — ключи доступа: видят только руководители
const forUser = (data, me) => (isBoss(me) ? data : { ...data, shares: [] });
export const POST = handle(async (req) => {
  const url = new URL(req.url);
  if (url.searchParams.has('share')) return sharedPost(req, url);
  const { me, users } = await auth(req);

  // Фото: тело запроса — сама картинка (браузер уже сжал её).
  if (url.searchParams.get('action') === 'photo') {
    const id = str(url.searchParams.get('id'), 80);
    const { buf, type } = await readPhoto(req);
    const kind = url.searchParams.get('kind') === 'after' ? 'after' : 'before'; // фото «до» или «после» устранения
    return json(forUser(await addPhoto(id, buf, type, kind, { uid: me.id, by: me.name }), me));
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

    // График обходов станции: раз в N дней, ответственный получает напоминание
    if (b.action === 'sched') {
      if (!isBoss(me)) throw new HttpError(403, 'forbidden');
      const st = Number(b.st), days = Math.round(Number(b.days) || 0);
      if (!STATION_IDS.has(st) || days < 0 || days > 120) throw new HttpError(400, 'bad');
      d.sched ||= {};
      if (!days) { if (!d.sched[st]) return NOCHANGE; delete d.sched[st]; return; }
      const resp = users.some((u) => u.id === b.resp && u.status === 'active') ? b.resp : null;
      d.sched[st] = { days, resp, uid: me.id, by: me.name, date: nowIso() };
      if (resp && resp !== me.id) {
        const s = DATA.stations.find((x) => x.id === st);
        notes.push({ to: resp, text: `${me.name} назначил(а) вас ответственным за обход станции ${st} «${s.name}» — раз в ${days} дн.` });
      }
      return;
    }

    // Ссылка подрядчику на одно замечание
    if (b.action === 'share' || b.action === 'unshare') {
      if (!isBoss(me)) throw new HttpError(403, 'forbidden');
      d.shares ||= [];
      if (b.action === 'unshare') {
        const i = d.shares.findIndex((x) => x.t === b.t);
        if (i < 0) return NOCHANGE;
        d.shares.splice(i, 1);
        return;
      }
      const id = str(b.id, 80);
      fullOf(d, id); // проверка, что замечание есть
      const days = Math.min(90, Math.max(1, Math.round(Number(b.days) || 14)));
      d.shares = d.shares.filter((x) => Date.parse(x.exp) > Date.now()); // просроченные убираем
      if (d.shares.length >= 500) throw new HttpError(400, 'toomany');
      created = { t: randomBytes(24).toString('base64url'), id, uid: me.id, by: me.name, date: nowIso(), exp: new Date(Date.now() + days * DAY).toISOString() };
      d.shares.push(created);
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
      d.shares = (d.shares || []).filter((x) => x.id !== id);
    } else {
      throw new HttpError(400, 'bad');
    }
  });
  await delFiles(removed);
  await notify(notes);
  return json({ ...forUser(data, me), created: created?.t || created?.id || null });
});
