// Serverless entry (Vercel). Bundled to api/index.js by `npm run build`. No background worker here:
// Supabase pg_cron calls /api/cron/tick every minute, and API requests also run due jobs.
import type http from 'node:http';
import { handle } from './app.ts';

export default function handler(req: http.IncomingMessage, res: http.ServerResponse) {
  // vercel.json rewrites every path to this function as /api/index?__path=<original path>; restore it.
  const url = new URL(req.url ?? '/', 'http://x');
  const original = url.searchParams.get('__path');
  if (original !== null) {
    url.searchParams.delete('__path');
    req.url = original + (url.search || '');
  }
  return handle(req, res);
}
