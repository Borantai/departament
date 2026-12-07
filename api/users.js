// Сотрудники: список для всех, управление — только администратор.
import { USERS, HttpError, json, handle, str, body, mutate, auth, pub, notify, ROLES } from './_lib.js';

const adminView = (u) => ({
  ...pub(u), login: u.login, phone: u.phone || '', status: u.status, created: u.created || '',
});

export const GET = handle(async (req) => {
  const { me, users } = await auth(req);
  if (me.role === 'admin') return json({ users: users.map(adminView) });
  return json({ users: users.filter((u) => u.status === 'active').map(pub) });
});

export const POST = handle(async (req) => {
  const { me } = await auth(req);
  if (me.role !== 'admin') throw new HttpError(403, 'forbidden');
  const b = await body(req);
  const id = str(b.id, 64);
  if (id === me.id) throw new HttpError(400, 'self'); // себя не блокируем и не понижаем
  let target, note;
  const users = await mutate(USERS, () => [], (list) => {
    const i = list.findIndex((u) => u.id === id);
    if (i < 0) throw new HttpError(404, 'notfound');
    const u = (target = list[i]);
    note = null;
    if (b.action === 'approve') {
      if (u.status !== 'pending') throw new HttpError(400, 'bad');
      u.role = ['employee', 'manager'].includes(b.role) ? b.role : 'employee';
      u.status = 'active';
      note = 'Ваша заявка одобрена. Добро пожаловать в реестр работ!';
    } else if (b.action === 'role') {
      if (!ROLES.includes(b.role)) throw new HttpError(400, 'bad');
      u.role = b.role;
    } else if (b.action === 'block') {
      u.status = 'blocked'; u.tv = (u.tv || 0) + 1;
    } else if (b.action === 'unblock') {
      if (u.status !== 'blocked') throw new HttpError(400, 'bad');
      u.status = 'active';
    } else if (b.action === 'delete') {
      list.splice(i, 1);
    } else {
      throw new HttpError(400, 'bad');
    }
  });
  if (note) await notify([{ to: target.id, text: note }]);
  return json({ users: users.map(adminView) });
});
