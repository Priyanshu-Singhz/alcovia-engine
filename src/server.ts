// Long-running entry point (local, or any VM/container): HTTP server + a 1-second job worker.
import http from 'node:http';
import path from 'node:path';

try { process.loadEnvFile(path.resolve(import.meta.dirname, '../.env')); } catch { /* no .env: embedded DB, mock payments */ }

const { handle, boot, refreshState } = await import('./app.ts');
const jobs = await import('./jobs.ts');
const { razorpayMode } = await import('./razorpay.ts');
const { now, fmtIST } = await import('./time.ts');

const PORT = Number(process.env.PORT ?? 4100);
await boot();
await refreshState();
const recovered = await jobs.recoverStaleJobs();
jobs.startWorker(1000, refreshState);
http.createServer(handle).listen(PORT, () => {
  console.log(`Alcovia engine on http://localhost:${PORT}  (db: ${process.env.DATABASE_URL ? 'Postgres' : 'embedded PGlite'}, payments: ${razorpayMode()}, clock ${fmtIST(now())} IST${recovered ? `, recovered ${recovered} in-flight jobs` : ''})`);
  console.log(`  admin  http://localhost:${PORT}/admin\n  pay    http://localhost:${PORT}/pay\n  app    http://localhost:${PORT}/app`);
});
