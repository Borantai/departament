// Станции линии и замечания по ним — только для вошедших.
import { json, handle, auth } from './_lib.js';
import DATA from './_stations.js';

export const GET = handle(async (req) => {
  await auth(req);
  return json(DATA);
});
