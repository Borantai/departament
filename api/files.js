// Файлы заданий: загружает только исполнитель, смотрят и скачивают все вошедшие.
// Файлы лежат в закрытом хранилище и отдаются только через эту функцию, после проверки входа.
import {
  WORKS, HttpError, json, handle, str, readJSON, mutate, NOCHANGE, auth, uid, today, nowIso,
  notify, putFile, getFile, delFiles, MAX_FILE,
} from './_lib.js';

// В браузере открываем только картинки и PDF; всё остальное — только скачивание
// (иначе загруженный HTML мог бы выполниться на нашем сайте).
const INLINE = /^(image\/(jpeg|png|webp|gif)|application\/pdf)$/;

export const GET = handle(async (req) => {
  await auth(req);
  const url = new URL(req.url);
  const { data: works } = await readJSON(WORKS, () => []);
  const w = works.find((x) => x.id === url.searchParams.get('work'));
  const f = w && (w.files || []).find((x) => x.id === url.searchParams.get('file'));
  if (!f) throw new HttpError(404, 'notfound');
  const r = await getFile(f.path);
  if (!r || r.statusCode !== 200) throw new HttpError(404, 'notfound');
  const inline = !url.searchParams.has('dl') && INLINE.test(f.type);
  return new Response(r.stream, {
    headers: {
      'content-type': inline ? f.type : 'application/octet-stream',
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=3600',
    },
  });
});

export const POST = handle(async (req) => {
  const { me } = await auth(req);
  const url = new URL(req.url);
  const workId = url.searchParams.get('work');

  if (url.searchParams.get('action') === 'delete') {
    const fileId = url.searchParams.get('file');
    let path = null;
    const list = await mutate(WORKS, () => [], (list) => {
      const w = list.find((x) => x.id === workId);
      const i = w ? (w.files || []).findIndex((x) => x.id === fileId) : -1;
      if (i < 0) return NOCHANGE;
      const f = w.files[i];
      if (f.uid !== me.id && me.role !== 'admin') throw new HttpError(403, 'forbidden');
      path = f.path;
      w.files.splice(i, 1);
    });
    if (path) await delFiles([path]);
    return json({ works: list });
  }

  // Загрузка: тело запроса — сам файл, имя — в адресе.
  const name = str(url.searchParams.get('name'), 150).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') || 'файл';
  const type = str((req.headers.get('content-type') || 'application/octet-stream').split(';')[0], 100).toLowerCase();
  if (Number(req.headers.get('content-length') || 0) > MAX_FILE) throw new HttpError(413, 'toolarge');

  const { data: works } = await readJSON(WORKS, () => []);
  const w = works.find((x) => x.id === workId);
  if (!w) throw new HttpError(404, 'notfound');
  if (w.assignee !== me.id) throw new HttpError(403, 'notassignee');
  if ((w.files || []).length >= 60) throw new HttpError(400, 'toomany');

  const buf = Buffer.from(await req.arrayBuffer());
  if (!buf.length) throw new HttpError(400, 'bad');
  if (buf.length > MAX_FILE) throw new HttpError(413, 'toolarge');

  const id = uid();
  const path = `files/${w.id}/${id}`;
  await putFile(path, buf, type);
  const meta = { id, name, size: buf.length, type, uid: me.id, by: me.name, date: nowIso(), path };
  let ww;
  let list;
  try {
    list = await mutate(WORKS, () => [], (l) => {
      ww = l.find((x) => x.id === w.id);
      if (!ww) throw new HttpError(404, 'notfound');
      (ww.files ||= []).push(meta);
      ww.updated = today();
    });
  } catch (e) {
    await delFiles([path]); // не оставляем «осиротевший» файл
    throw e;
  }
  if (ww.createdBy && ww.createdBy !== me.id) {
    await notify([{ to: ww.createdBy, text: `${me.name} прикрепил(а) файл «${name}» к заданию «${ww.title}»`, workId: ww.id }]);
  }
  return json({ works: list });
});
