// Уведомления текущего пользователя.
import { NOTIFS, json, handle, body, readJSON, mutate, NOCHANGE, auth } from './_lib.js';
import { remindRounds } from './problems.js';

export const GET = handle(async (req) => {
  const { me } = await auth(req);
  await remindRounds(); // напоминания об обходах по графику (без отдельного планировщика)
  const { data } = await readJSON(NOTIFS, () => ({}));
  const list = (data[me.id] || []).slice(0, 60);
  return json({ notifs: list, unread: list.filter((n) => !n.read).length });
});

export const POST = handle(async (req) => {
  const { me } = await auth(req);
  const b = await body(req);
  const ids = Array.isArray(b.ids) ? new Set(b.ids.map(String)) : null; // нет списка — прочитать все
  const data = await mutate(NOTIFS, () => ({}), (d) => {
    const arr = d[me.id] || [];
    let changed = false;
    for (const n of arr) if (!n.read && (!ids || ids.has(n.id))) { n.read = true; changed = true; }
    if (!changed) return NOCHANGE;
  });
  const list = (data[me.id] || []).slice(0, 60);
  return json({ notifs: list, unread: list.filter((n) => !n.read).length });
});
