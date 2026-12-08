// Вход, регистрация, профиль.
import {
  USERS, NOTIFS, HttpError, json, handle, str, body, readJSON, mutate, NOCHANGE, uid, nowIso,
  hashPw, checkPw, makeToken, sessionCookie, auth, self, notify, safeEq, logEvent, liveToken, readVer,
} from './_lib.js';

const LOGIN_RE = /^[a-z0-9._-]{3,32}$/;

async function unreadOf(id) {
  const { data } = await readJSON(NOTIFS, () => ({}));
  return (data[id] || []).filter((n) => !n.read).length;
}

export const GET = handle(async (req) => {
  // Лёгкая проверка «были ли изменения»: только метка времени, без данных и без входа.
  if (new URL(req.url).searchParams.has('v')) {
    return json({ v: await readVer() }, 200, { 'cache-control': 'no-store' });
  }
  const { me } = await auth(req);
  if (new URL(req.url).searchParams.has('live')) return json(await liveToken(me));
  return json({ me: self(me), unread: await unreadOf(me.id) });
});

export const POST = handle(async (req) => {
  const b = await body(req);

  if (b.action === 'register') {
    const login = str(b.login, 32).toLowerCase();
    const pw = String(b.password || '');
    const name = str(b.name, 120);
    if (!LOGIN_RE.test(login) || pw.length < 8 || pw.length > 200 || name.length < 3) throw new HttpError(400, 'bad');
    // Код администратора = EDIT_PASSWORD из настроек Vercel. С ним аккаунт сразу администратор.
    const E = process.env.EDIT_PASSWORD;
    const code = String(b.adminCode || '');
    const isAdmin = !!E && !!code && safeEq(code, E);
    if (code && !isAdmin) throw new HttpError(403, 'admincode');
    const pass = await hashPw(pw);
    let created;
    const users = await mutate(USERS, () => [], (list) => {
      if (list.some((u) => u.login === login)) throw new HttpError(409, 'exists');
      created = {
        id: uid(), login, name, pos: str(b.pos, 120), unit: str(b.unit, 120), phone: str(b.phone, 40),
        role: isAdmin ? 'admin' : 'employee', status: isAdmin ? 'active' : 'pending',
        pass, tv: 0, created: nowIso(),
      };
      list.push(created);
    });
    await logEvent({
      type: 'register', uid: created.id, name, login, pos: created.pos, unit: created.unit, phone: created.phone,
      admin: isAdmin,
    });
    if (isAdmin) {
      return json({ status: 'active', me: self(created), unread: 0 }, 200, { 'set-cookie': sessionCookie(await makeToken(created)) });
    }
    await notify(users.filter((u) => u.role === 'admin' && u.status === 'active').map((a) => ({
      to: a.id, text: `Новая заявка на регистрацию: ${name}${created.pos ? ' (' + created.pos + ')' : ''}`,
    })));
    return json({ status: 'pending' });
  }

  if (b.action === 'login') {
    const login = str(b.login, 32).toLowerCase();
    const pw = String(b.password || '');
    const { data: users } = await readJSON(USERS, () => []);
    const u = users.find((x) => x.login === login);
    if (u && u.lock && u.lock > Date.now()) throw new HttpError(429, 'locked');
    const ok = u ? await checkPw(pw, u.pass) : (await hashPw(pw), false); // одинаковое время ответа
    if (!ok) {
      // 5 неверных паролей подряд — вход в этот аккаунт закрыт на 10 минут.
      if (u) await mutate(USERS, () => [], (list) => {
        const x = list.find((y) => y.id === u.id);
        if (!x) return NOCHANGE;
        x.fails = (x.fails || 0) + 1;
        if (x.fails >= 5) { x.lock = Date.now() + 10 * 60e3; x.fails = 0; }
      });
      throw new HttpError(401, 'badlogin');
    }
    if (u.status === 'pending') throw new HttpError(403, 'pending');
    if (u.status !== 'active') throw new HttpError(403, 'blocked');
    if (u.fails || u.lock) await mutate(USERS, () => [], (list) => {
      const x = list.find((y) => y.id === u.id);
      if (!x) return NOCHANGE;
      delete x.fails; delete x.lock;
    });
    return json({ me: self(u), unread: await unreadOf(u.id) }, 200, { 'set-cookie': sessionCookie(await makeToken(u)) });
  }

  if (b.action === 'logout') return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) });

  if (b.action === 'profile') {
    const { me } = await auth(req);
    let out;
    await mutate(USERS, () => [], (list) => {
      const u = list.find((x) => x.id === me.id);
      if (!u) throw new HttpError(401, 'auth');
      const name = str(b.name, 120);
      if (name.length >= 3) u.name = name;
      u.pos = str(b.pos, 120); u.unit = str(b.unit, 120); u.phone = str(b.phone, 40);
      if (b.about !== undefined) u.about = str(b.about, 1000); // «Обо мне» — видят только сам и администратор
      out = u;
    });
    return json({ me: self(out) });
  }

  if (b.action === 'password') {
    const { me } = await auth(req);
    const np = String(b.newPassword || '');
    if (np.length < 8 || np.length > 200) throw new HttpError(400, 'bad');
    if (!(await checkPw(String(b.oldPassword || ''), me.pass))) throw new HttpError(403, 'badold');
    const pass = await hashPw(np);
    let out;
    await mutate(USERS, () => [], (list) => {
      const u = list.find((x) => x.id === me.id);
      if (!u) throw new HttpError(401, 'auth');
      u.pass = pass; u.tv = (u.tv || 0) + 1; // все старые сессии перестают действовать
      out = u;
    });
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie(await makeToken(out)) });
  }

  throw new HttpError(400, 'bad');
});
