// Работы и задания.
// Права: ставить задания, назначать, править и удалять — руководители и администратор.
// Комментарии и файлы — только исполнитель задания. Этап меняют исполнитель и руководители.
// Смотреть и скачивать — все вошедшие сотрудники.
import {
  WORKS, HttpError, json, handle, str, body, readJSON, mutate, NOCHANGE, auth, isBoss,
  uid, today, nowIso, okDate, notify, delFiles,
} from './_lib.js';

const DIRS = ['ts', 'kp', 'lifts', 'estakada', 'vnd', 'di', 'remarks'];
const MAXSTAGE = { ts: 3, kp: 3, lifts: 6, estakada: 3, vnd: 3, di: 3, remarks: 4 };

export const GET = handle(async (req) => {
  await auth(req);
  const { data } = await readJSON(WORKS, () => []);
  return json({ works: data });
});

export const POST = handle(async (req) => {
  const { me, users } = await auth(req);
  const b = await body(req);
  const active = (id) => users.find((u) => u.id === id && u.status === 'active');
  const notes = []; // уведомления отправляем после успешной записи
  const tell = (to, text, workId) => { if (to && to !== me.id) notes.push({ to, text, workId }); };
  let removedFiles = [];

  const list = await mutate(WORKS, () => [], (list) => {
    notes.length = 0; removedFiles = [];

    if (b.action === 'add') {
      if (!isBoss(me)) throw new HttpError(403, 'forbidden');
      const dir = DIRS.includes(b.dir) ? b.dir : null;
      const title = str(b.title, 200);
      if (!dir || !title) throw new HttpError(400, 'bad');
      // Повторная отправка той же формы (id задаёт браузер) не создаёт дубль.
      const id = /^[\w-]{8,64}$/.test(b.id || '') ? b.id : uid();
      if (list.some((x) => x.id === id)) return NOCHANGE;
      const a = b.assignee ? active(b.assignee) : null;
      if (b.assignee && !a) throw new HttpError(400, 'badassignee');
      list.push({
        id, dir, title, object: str(b.object, 150), due: okDate(str(b.due, 10)), desc: str(b.desc, 3000),
        stage: 0, created: today(), updated: today(),
        createdBy: me.id, createdByName: me.name,
        assignee: a ? a.id : null, owner: a ? a.name : '',
        comments: [], files: [],
        history: [{ date: today(), stage: 0, by: me.name, uid: me.id, note: a ? `Задание поставлено: ${a.name}` : 'Работа внесена' }],
      });
      if (a) tell(a.id, `${me.name} поставил(а) вам задание «${title}»`, id);
      return;
    }

    const w = list.find((x) => x.id === b.id);
    if (!w) throw new HttpError(404, 'notfound');
    const mineTask = w.assignee === me.id;

    if (b.action === 'update') {
      if (!mineTask && !isBoss(me)) throw new HttpError(403, 'forbidden');
      const stage = Math.max(0, Math.min(MAXSTAGE[w.dir] ?? 0, Number(b.stage) || 0));
      const note = str(b.note, 1000);
      if (stage === Number(w.stage) && !note) return NOCHANGE;
      w.stage = stage; w.updated = today();
      (w.history ||= []).push({ date: today(), stage, by: me.name, uid: me.id, note });
      if (mineTask) tell(w.createdBy, `${me.name} обновил(а) этап задания «${w.title}»`, w.id);
      else tell(w.assignee, `${me.name} изменил(а) этап вашего задания «${w.title}»`, w.id);
    } else if (b.action === 'comment') {
      if (!mineTask) throw new HttpError(403, 'notassignee');
      const text = str(b.text, 2000);
      if (!text) throw new HttpError(400, 'bad');
      (w.comments ||= []).push({ id: uid(), uid: me.id, by: me.name, date: nowIso(), text });
      w.updated = today();
      tell(w.createdBy, `${me.name} оставил(а) комментарий к заданию «${w.title}»`, w.id);
    } else if (b.action === 'assign') {
      if (!isBoss(me)) throw new HttpError(403, 'forbidden');
      const a = b.assignee ? active(b.assignee) : null;
      if (b.assignee && !a) throw new HttpError(400, 'badassignee');
      if ((a ? a.id : null) === (w.assignee || null)) return NOCHANGE;
      w.assignee = a ? a.id : null; w.owner = a ? a.name : '';
      if (!w.createdBy) { w.createdBy = me.id; w.createdByName = me.name; }
      w.updated = today();
      (w.history ||= []).push({ date: today(), stage: Number(w.stage) || 0, by: me.name, uid: me.id, note: a ? `Исполнитель: ${a.name}` : 'Исполнитель снят' });
      if (a) tell(a.id, `${me.name} поставил(а) вам задание «${w.title}»`, w.id);
    } else if (b.action === 'edit') {
      if (!isBoss(me)) throw new HttpError(403, 'forbidden');
      const title = str(b.title, 200);
      if (!title) throw new HttpError(400, 'bad');
      w.title = title; w.object = str(b.object, 150); w.due = okDate(str(b.due, 10)); w.desc = str(b.desc, 3000);
      w.updated = today();
    } else if (b.action === 'delete') {
      const can = me.role === 'admin' || w.createdBy === me.id || (isBoss(me) && !w.createdBy);
      if (!can) throw new HttpError(403, 'forbidden');
      removedFiles = (w.files || []).map((f) => f.path).filter(Boolean);
      list.splice(list.indexOf(w), 1);
    } else {
      throw new HttpError(400, 'bad');
    }
  });

  await delFiles(removedFiles);
  await notify(notes);
  return json({ works: list });
});
