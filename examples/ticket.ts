// Needs the API and a worker running. Starts a ticket and approves the draft.
//
// The ticket text is row 17 of the train split of the Bitext customer-support dataset
// (https://huggingface.co/datasets/bitext/Bitext-customer-support-llm-chatbot-training-dataset,
// CDLA-Sharing-1.0), with its {{Order Number}} placeholder replaced by ORDER_ID.
// The order lookup reads the support_orders table, so the reply says the order was not
// found unless that order id is in the table.
import { HttpClient, supportTicketAgent } from '../src/index.js';

const client = new HttpClient(
  process.env.API_URL ?? 'http://localhost:3000',
  process.env.API_KEY ?? 'dev-key',
);
const orderId = process.env.ORDER_ID ?? '12345';
const until = async <T>(fn: () => Promise<T | undefined | null | false>): Promise<T> => {
  for (let i = 0; i < 150; i++) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('timed out: is a worker running?');
};

const id = await client.start(supportTicketAgent, {
  ticketId: `bitext-17-${Date.now()}`,
  customerEmail: 'customer@example.com',
  text: `I bought the same item twice, cancel order ${orderId}`,
});
console.log('started', id);
const waiting = await until(async () => (await client.get(id)).pendingApproval);
console.log('waiting for approval:', waiting);
await client.approve(id, true, 'support-lead');
const done = await until(async () => {
  const wf = await client.get(id);
  return wf.status !== 'running' && wf;
});
console.log('finished:', done.status, done.result);
console.log('usage:', await client.query(id, 'usage'));
console.log('audit:', (await client.audit(id)).map((a) => a.activity).join(' -> '));
