// Отдача чертежей из api/_plans (файлы попадают в функцию через includeFiles в vercel.json).
import { readFile } from 'node:fs/promises';
import { HttpError } from './_lib.js';

export async function planImage(name, re) {
  if (!re.test(name)) throw new HttpError(404, 'notfound');
  let buf;
  try { buf = await readFile(new URL(`./_plans/${name}`, import.meta.url)); }
  catch { buf = await readFile(`${process.cwd()}/api/_plans/${name}`).catch(() => null); }
  if (!buf) throw new HttpError(404, 'notfound');
  return new Response(buf, {
    headers: { 'content-type': 'image/webp', 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' },
  });
}
