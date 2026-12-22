import { afterAll, describe, expect, it } from 'vitest';
import {
  findOrderId,
  MemoryDesk,
  PostgresDesk,
  RuleBasedProvider,
  type LlmRequest,
  type SupportDesk,
} from '../src/index.js';

const model = new RuleBasedProvider();
const ask = (system: string, text: string, extra: Partial<LlmRequest> = {}) =>
  model.complete({ system, messages: [{ role: 'user', content: text }], maxTokens: 100, ...extra });
const tools = [{ name: 'lookupOrder', description: '', inputSchema: {} }];

describe('rule-based model', () => {
  it('finds order ids in ticket text', () => {
    expect(findOrderId('I was charged twice for ORD-42')).toBe('ORD-42');
    expect(findOrderId('I bought the same item twice, cancel order 12345')).toBe('12345');
    expect(findOrderId('cancel purchase #A-77')).toBe('A-77');
    expect(findOrderId('how do I get my money back?')).toBeUndefined();
  });

  it('classifies by keyword', async () => {
    expect((await ask('Classify the ticket.', 'I need a refund')).text).toBe('billing');
    expect((await ask('Classify the ticket.', 'cancel order 12345')).text).toBe('general');
  });

  it('looks up the order only when the ticket names one', async () => {
    const withOrder = await ask('Draft a reply.', 'cancel order 12345', { tools });
    expect(withOrder.toolCalls).toEqual([
      { id: 'call_1', name: 'lookupOrder', input: { orderId: '12345' } },
    ]);
    const without = await ask('Draft a reply.', 'how do I get my money back?', { tools });
    expect(without.toolCalls).toEqual([]);
    expect(without.text).toMatch(/team will review/);
  });

  it('writes the reply from the lookup result', async () => {
    const reply = (content: string) =>
      model.complete({
        system: 'Draft a reply.',
        tools,
        maxTokens: 100,
        messages: [
          { role: 'user', content: 'cancel order 12345' },
          { role: 'assistant', text: '', toolCalls: [] },
          { role: 'tool', results: [{ id: 'call_1', content }] },
        ],
      });
    const found = { orderId: '12345', found: true, status: 'shipped' };
    expect((await reply(JSON.stringify(found))).text).toMatch(/Order 12345 is currently shipped/);
    const missing = { orderId: '12345', found: false };
    expect((await reply(JSON.stringify(missing))).text).toMatch(/could not find order 12345/);
  });
});

const url = process.env.DATABASE_URL;
const pgDesk = url ? new PostgresDesk(url) : undefined;
if (pgDesk) await pgDesk.migrate();
afterAll(() => pgDesk?.close());

const desks: Array<[string, () => SupportDesk]> = [['memory', () => new MemoryDesk()]];
if (pgDesk) desks.push(['postgres', () => pgDesk]);

for (const [name, makeDesk] of desks) {
  describe(`support desk (${name})`, () => {
    it('stores one reply per idempotency key and reports unknown orders', async () => {
      const desk = makeDesk();
      const key = `test-${Date.now()}-${Math.random()}`;
      await desk.send(key, { to: 'customer@example.com', body: 'first' });
      await desk.send(key, { to: 'customer@example.com', body: 'retry' });
      await desk.claim(key);
      await desk.claim(key);
      await desk.release(key);
      expect(await desk.lookupOrder(key)).toEqual({ orderId: key, found: false });
      if (desk instanceof MemoryDesk) {
        expect([...desk.outbox.values()]).toEqual([{ to: 'customer@example.com', body: 'first' }]);
        expect(desk.claimed.size).toBe(0);
      }
    });
  });
}
