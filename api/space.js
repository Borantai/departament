// Личное пространство: свои фото, видео, отчёты, презентации.
// Видит и меняет только владелец; администратор — у любого сотрудника (чтобы помочь и исправить).
// Большие файлы браузер грузит сразу в хранилище (минуя функцию с её пределом 4,5 МБ):
// функция только выдаёт разовый ключ на загрузку в папку владельца и затем записывает файл в список.
import { get, head, del } from '@vercel/blob';
import { handleUpload } from '@vercel/blob/client';
import { HttpError, json, handle, str, body, readJSON, mutate, NOCHANGE, auth, uid, nowIso, USERS, putFile, MAX_FILE } from './_lib.js';

export const MAX_SIZE = 200 * 1024 * 1024; // один файл — до 200 МБ
export const QUOTA = 500 * 1024 * 1024;    // у каждого — до 500 МБ
const MAX_FILES = 1000;
const INDEX = (u) => `data/space/${u}.json`;
const DEF = () => ({ files: [] });
const PREFIX = (u) => `space/${u}/`;
// В браузере открываем только безопасные типы; остальное (HTML, SVG и т. п.) — только скачивание.
const INLINE = /^(image\/(jpeg|png|webp|gif)|application\/pdf|video\/(mp4|webm|quicktime)|audio\/(mpeg|mp4|ogg|wav))$/;
const cleanName = (v) => str(v, 150).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') || 'файл';
const used = (d) => d.files.reduce((a, f) => a + (f.size || 0), 0);

// Чьё пространство: своё — всегда, чужое — только администратору.
function targetOf(me, users, want) {
  const t = want || me.id;
  if (t !== me.id && me.role !== 'admin') throw new HttpError(403, 'forbidden');
  const u = users.find((x) => x.id === t);
  if (!u) throw new HttpError(404, 'notfound');
  return u;
}
const view = (d, u) => ({ owner: { id: u.id, name: u.name }, files: d.files, used: used(d), quota: QUOTA, maxSize: MAX_SIZE });

export const GET = handle(async (req) => {
  const { me, users } = await auth(req);
  const url = new URL(req.url);

  // Администратору — сводка: сколько места занимает каждый
  if (url.searchParams.has('summary')) {
    if (me.role !== 'admin') throw new HttpError(403, 'forbidden');
    const act = users.filter((u) => u.status === 'active');
    const rows = await Promise.all(act.map(async (u) => {
      const { data } = await readJSON(INDEX(u.id), DEF);
      return { id: u.id, name: u.name, count: data.files.length, used: used(data) };
    }));
    return json({ users: rows, quota: QUOTA });
  }

  // Фото профиля: видят сам сотрудник и администратор
  if (url.searchParams.has('avatar')) {
    const u = targetOf(me, users, url.searchParams.get('avatar') || null);
    if (!u.avPath) throw new HttpError(404, 'notfound');
    const r = await get(u.avPath, { access: 'private' });
    if (!r || !r.stream) throw new HttpError(404, 'notfound');
    return new Response(r.stream, { headers: { 'content-type': 'image/jpeg', 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' } });
  }

  const u = targetOf(me, users, url.searchParams.get('uid'));
  const { data } = await readJSON(INDEX(u.id), DEF);
  const fid = url.searchParams.get('file');
  if (!fid) return json(view(data, u));

  const f = data.files.find((x) => x.id === fid);
  if (!f) throw new HttpError(404, 'notfound');
  // Перемотка видео: пересылаем запрос части файла (Range) в хранилище
  const range = req.headers.get('range');
  const r = await get(f.path, { access: 'private', ...(range && /^bytes=\d*-\d*$/.test(range) ? { headers: { range } } : {}) });
  if (!r || !r.stream) throw new HttpError(404, 'notfound');
  const inline = !url.searchParams.has('dl') && INLINE.test(f.type);
  const h = {
    'content-type': inline ? f.type : 'application/octet-stream',
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    'x-content-type-options': 'nosniff',
    // не храним в кэше браузера: на общем компьютере следующий вошедший не увидит чужие файлы
    'cache-control': 'private, no-store',
    'accept-ranges': 'bytes',
  };
  const cr = r.headers && r.headers.get('content-range');
  const cl = r.headers && r.headers.get('content-length');
  if (cr) h['content-range'] = cr;
  if (cl) h['content-length'] = cl;
  return new Response(r.stream, { status: cr ? 206 : 200, headers: h });
});

export const POST = handle(async (req) => {
  const url = new URL(req.url);

  // 1) Ключ на прямую загрузку: только в свою папку (админ — в папку сотрудника), с пределом размера
  if (url.searchParams.has('upload')) {
    const b = await body(req);
    const res = await handleUpload({
      request: req,
      body: b,
      onBeforeGenerateToken: async (pathname, clientPayload) => {
        const { me, users } = await auth(req);
        const u = targetOf(me, users, str(clientPayload, 80) || null);
        if (!pathname.startsWith(PREFIX(u.id)) || pathname.includes('..')) throw new HttpError(403, 'forbidden');
        const { data } = await readJSON(INDEX(u.id), DEF);
        if (data.files.length >= MAX_FILES) throw new HttpError(400, 'toomany');
        const left = QUOTA - used(data);
        if (left <= 0) throw new HttpError(413, 'quota');
        return { maximumSizeInBytes: Math.min(MAX_SIZE, left), addRandomSuffix: false, allowOverwrite: false, validUntil: Date.now() + 3600e3 };
      },
    });
    return json(res);
  }

  const { me, users } = await auth(req);

  // Новое фото профиля: тело — картинка (браузер уже обрезал до квадрата и сжал)
  if (url.searchParams.has('avatar')) {
    const u = targetOf(me, users, url.searchParams.get('uid') || null);
    const type = str((req.headers.get('content-type') || '').split(';')[0], 60).toLowerCase();
    if (!/^image\/(jpeg|png|webp)$/.test(type)) throw new HttpError(400, 'bad');
    const buf = Buffer.from(await req.arrayBuffer());
    if (!buf.length || buf.length > MAX_FILE) throw new HttpError(413, 'toolarge');
    const path = `avatars/${u.id}/${Date.now()}.jpg`;
    await putFile(path, buf, type);
    let old = null;
    await mutate(USERS, () => [], (list) => {
      const x = list.find((y) => y.id === u.id);
      if (!x) throw new HttpError(404, 'notfound');
      old = x.avPath || null; x.avPath = path; x.av = Date.now();
    });
    if (old) await del(old).catch(() => {});
    return json({ av: Date.now() });
  }

  const b = await body(req);
  const u = targetOf(me, users, str(b.uid, 80) || null);

  if (b.action === 'delavatar') {
    let old = null;
    await mutate(USERS, () => [], (list) => {
      const x = list.find((y) => y.id === u.id);
      if (!x || !x.avPath) return NOCHANGE;
      old = x.avPath; delete x.avPath; x.av = 0;
    });
    if (old) await del(old).catch(() => {});
    return json({ av: 0 });
  }

  // 2) Файл загружен — проверяем его в хранилище и записываем в список
  if (b.action === 'add') {
    const path = str(b.path, 400);
    if (!path.startsWith(PREFIX(u.id)) || path.includes('..')) throw new HttpError(403, 'forbidden');
    let h;
    try { h = await head(path); } catch { throw new HttpError(404, 'notfound'); }
    let tooBig = false;
    const data = await mutate(INDEX(u.id), DEF, (d) => {
      if (d.files.some((x) => x.path === path)) return NOCHANGE;
      if (used(d) + h.size > QUOTA || h.size > MAX_SIZE) { tooBig = true; return NOCHANGE; }
      d.files.unshift({
        id: uid(), name: cleanName(b.name), size: h.size,
        type: str(h.contentType || b.type || 'application/octet-stream', 100).toLowerCase(),
        path, date: nowIso(), by: me.name, uid: me.id,
      });
      d.files.splice(MAX_FILES);
    });
    if (tooBig) { await del(path).catch(() => {}); throw new HttpError(413, 'quota'); }
    return json(view(data, u));
  }

  if (b.action === 'rename') {
    const data = await mutate(INDEX(u.id), DEF, (d) => {
      const f = d.files.find((x) => x.id === b.id);
      if (!f) throw new HttpError(404, 'notfound');
      const name = cleanName(b.name);
      if (f.name === name) return NOCHANGE;
      f.name = name;
    });
    return json(view(data, u));
  }

  if (b.action === 'delete') {
    const ids = new Set((Array.isArray(b.ids) ? b.ids : [b.id]).map(String));
    let paths = [];
    const data = await mutate(INDEX(u.id), DEF, (d) => {
      paths = d.files.filter((x) => ids.has(x.id)).map((x) => x.path);
      if (!paths.length) return NOCHANGE;
      d.files = d.files.filter((x) => !ids.has(x.id));
    });
    if (paths.length) await del(paths).catch(() => {});
    return json(view(data, u));
  }

  throw new HttpError(400, 'bad');
});
