// Депо: перечень зданий и помещений, чертежи — только для вошедших.
import { readFile } from 'node:fs/promises';
import { json, handle, auth, HttpError } from './_lib.js';
import DATA from './_depot.js';

export const GET = handle(async (req) => {
  await auth(req);
  const img = new URL(req.url).searchParams.get('img');
  if (!img) return json(DATA);
  if (!/^p\d{1,2}\.jpg$/.test(img)) throw new HttpError(404, 'notfound');
  let buf;
  try { buf = await readFile(new URL(`./_depot/${img}`, import.meta.url)); }
  catch { buf = await readFile(`${process.cwd()}/api/_depot/${img}`).catch(() => null); }
  if (!buf) throw new HttpError(404, 'notfound');
  return new Response(buf, {
    headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' },
  });
});
