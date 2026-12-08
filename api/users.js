// Сотрудники: список для всех, управление и журнал заявок — только администратор.
import {
  USERS, AUDIT, HttpError, json, handle, str, body, mutate, readJSON, auth, pub, notify, logEvent, ROLES,
} from './_lib.js';

const adminView = (u) => ({
  ...pub(u), login: u.login, phone: u.phone || '', status: u.status, created: u.created || '', about: u.about || '', av: u.av || 0,
});

const auditOf = async () => (await readJSON(AUDIT, () => [])).data;

export const GET = handle(async (req) => {
  const { me, users } = await auth(req);
  if (me.role === 'admin') return json({ users: users.map(adminView), audit: await auditOf() });
  // телефон коллег виден всем вошедшим — для кнопок «Позвонить» и «WhatsApp»
  return json({ users: users.filter((u) => u.status === 'active').map((u) => ({ ...pub(u), phone: u.phone || '' })) });
});

export const POST = handle(async (req) => {
  const { me } = await auth(req);
  if (me.role !== 'admin') throw new HttpError(403, 'forbidden');
  const b = await body(req);
  const id = str(b.id, 64);
  if (id === me.id) throw new HttpError(400, 'self'); // себя не блокируем и не понижаем
  let target, note, ev;
  const users = await mutate(USERS, () => [], (list) => {
    const i = list.findIndex((u) => u.id === id);
    if (i < 0) throw new HttpError(404, 'notfound');
    const u = (target = list[i]);
    note = null;
    ev = { uid: u.id, name: u.name, login: u.login, pos: u.pos || '', unit: u.unit || '' };
    if (b.action === 'approve') {
      if (u.status !== 'pending') throw new HttpError(400, 'bad');
      u.role = ['employee', 'manager'].includes(b.role) ? b.role : 'employee';
      u.status = 'active';
      note = 'Ваша заявка одобрена. Добро пожаловать в реестр работ!';
      Object.assign(ev, { type: 'approve', role: u.role });
    } else if (b.action === 'role') {
      if (!ROLES.includes(b.role)) throw new HttpError(400, 'bad');
      Object.assign(ev, { type: 'role', from: u.role, role: b.role });
      u.role = b.role;
    } else if (b.action === 'block') {
      u.status = 'blocked'; u.tv = (u.tv || 0) + 1;
      ev.type = 'block';
    } else if (b.action === 'unblock') {
      if (u.status !== 'blocked') throw new HttpError(400, 'bad');
      u.status = 'active';
      ev.type = 'unblock';
    } else if (b.action === 'delete') {
      ev.type = u.status === 'pending' ? 'reject' : 'delete'; // удаление заявки = отказ
      list.splice(i, 1);
    } else {
      throw new HttpError(400, 'bad');
    }
  });
  await logEvent({ ...ev, by: me.id, byName: me.name });
  if (note) await notify([{ to: target.id, text: note }]);
  // Другим администраторам — кто разобрал заявку (чтобы не разбирали дважды)
  if (ev.type === 'approve' || ev.type === 'reject') {
    const what = ev.type === 'approve' ? 'одобрил(а) заявку' : 'отклонил(а) заявку';
    await notify(users.filter((u) => u.role === 'admin' && u.status === 'active' && u.id !== me.id)
      .map((a) => ({ to: a.id, text: `${me.name} ${what}: ${target.name}` })));
  }
  return json({ users: users.map(adminView), audit: await auditOf() });
});
