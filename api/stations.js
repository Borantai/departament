// Станции линии, замечания и чертежи ЭП — только для вошедших.
import { json, handle, auth } from './_lib.js';
import { planImage } from './_img.js';
import DATA from './_stations.js';
import PLANS from './_splans.js';

const FULL = { ...DATA, plans: PLANS };

export const GET = handle(async (req) => {
  await auth(req);
  const img = new URL(req.url).searchParams.get('img');
  if (img) return planImage(img, /^s\d{1,3}\.webp$/);
  return json(FULL);
});
