import { createServer } from 'node:http';
import { providerFromEnv } from './ai/provider.js';
import { PostgresDesk } from './ai/support-desk.js';
import { supportActivities, supportTicketAgent } from './ai/support-ticket.js';
import { intFromEnv, storeFromEnv } from './config.js';
import { log } from './log.js';
import { metrics, registry as metricsRegistry } from './metrics.js';
import { Scheduler } from './scheduler.js';
import { registry } from './sdk/define.js';
import { startTracing } from './telemetry.js';
import { Worker } from './worker.js';

// Validate settings before connecting to anything.
const concurrency = intFromEnv('WORKER_CONCURRENCY', 4);
const leaseMs = intFromEnv('LEASE_MS', 30_000);
// 0 means no metrics server.
const metricsPort = intFromEnv('METRICS_PORT', 0);
const stopTracing = startTracing('workflow-worker');
const store = await storeFromEnv();
const desk = new PostgresDesk(process.env.DATABASE_URL!);
await desk.migrate();
const activities = supportActivities(providerFromEnv(), desk);
const workers = Array.from(
  { length: concurrency },
  () =>
    new Worker({
      store,
      workflows: registry(supportTicketAgent),
      activities,
      leaseMs,
      onError: (err, task) => log.error({ err, taskId: task?.id }, 'task failed'),
    }),
);
const scheduler = new Scheduler(store, [
  (now) => store.prune(now),
  async (now) => {
    const stats = await store.stats(now);
    metrics.running.set(stats.running);
    metrics.ready.set(stats.readyTasks);
  },
]);
workers.forEach((w) => w.start());
scheduler.start(5000, (err) => log.error({ err }, 'scheduler failed'));

const metricsServer = metricsPort
  ? createServer((_req, res) => {
      res.writeHead(200, { 'content-type': metricsRegistry.contentType });
      void metricsRegistry.metrics().then((body) => res.end(body));
    }).listen(metricsPort)
  : undefined;
log.info({ pid: process.pid }, 'worker started');

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    void (async () => {
      await Promise.all(workers.map((w) => w.stop()));
      await scheduler.stop();
      metricsServer?.close();
      await Promise.all([store.close(), desk.close(), stopTracing()]);
      process.exit(0);
    })();
  });
}
