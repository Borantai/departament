// Депо: генплан, здания, этажи, помещения и чертежи — только для вошедших.
import { json, handle, auth } from './_lib.js';
import { planImage } from './_img.js';
import DATA from './_depot.js';

export const GET = handle(async (req) => {
  await auth(req);
  const img = new URL(req.url).searchParams.get('img');
  if (img) return planImage(img, /^d\d{1,3}\.webp$/);
  return json(DATA);
});
