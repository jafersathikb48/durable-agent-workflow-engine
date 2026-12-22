import { supportTicketAgent } from './ai/support-ticket.js';
import { createApi } from './api/server.js';
import { intFromEnv, parseApiKeys, storeFromEnv, ticketSchema } from './config.js';
import { log } from './log.js';
import { registry } from './sdk/define.js';
import { startTracing } from './telemetry.js';

const apiKeys = parseApiKeys(process.env.API_KEYS);
const port = intFromEnv('PORT', 3000);
const stopTracing = startTracing('workflow-api');
const store = await storeFromEnv();
const server = createApi({
  store,
  apiKeys,
  workflows: registry(supportTicketAgent),
  inputSchemas: { [supportTicketAgent.name]: ticketSchema },
});
server.listen(port, () => log.info({ port }, 'API listening'));

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    server.close(
      () => void Promise.all([store.close(), stopTracing()]).then(() => process.exit(0)),
    );
    server.closeAllConnections();
  });
}
