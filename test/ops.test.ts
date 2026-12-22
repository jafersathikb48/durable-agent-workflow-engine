import { describe, expect, it } from 'vitest';
import { createApi, MemoryStore, Worker, type WorkflowFn } from '../src/index.js';

async function withServer(
  run: (base: string) => Promise<void>,
  store = new MemoryStore(),
  workflows: Record<string, WorkflowFn> = {},
): Promise<void> {
  const server = createApi({ store, workflows, apiKeys: { k: 't' } });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    await run(base);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

describe('operations endpoints', () => {
  it('serves the UI and metrics without a key, but not the data', async () => {
    await withServer(async (base) => {
      expect((await (await fetch(base)).text()).includes('Workflow Timeline')).toBe(true);
      const metrics = await (await fetch(`${base}/metrics`)).text();
      expect(metrics.includes('wf_http_requests_total')).toBe(true);
      expect((await fetch(`${base}/workflows`)).status).toBe(401);
    });
  });

  it('sends hardening headers on the page and on JSON responses', async () => {
    await withServer(async (base) => {
      const page = await fetch(base);
      expect(page.headers.get('x-content-type-options')).toBe('nosniff');
      expect(page.headers.get('content-security-policy')).toMatch(/frame-ancestors 'none'/);
      const health = await fetch(`${base}/healthz`);
      expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    });
  });

  it('answers 400 for malformed percent-encoding in a workflow id', async () => {
    await withServer(async (base) => {
      const res = await fetch(`${base}/workflows/%E0%A4%A`, { headers: { 'x-api-key': 'k' } });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(/percent-encoding/);
    });
  });

  it('ignores an invalid Last-Event-ID on the event stream', async () => {
    const store = new MemoryStore();
    const workflows: Record<string, WorkflowFn> = { w: async () => 1 };
    await withServer(
      async (base) => {
        const headers = { 'x-api-key': 'k' };
        await fetch(`${base}/workflows`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ type: 'w', id: 'a' }),
        });
        const worker = new Worker({ store, workflows, activities: {} });
        while (await worker.runOnce());
        const res = await fetch(`${base}/workflows/a/events`, {
          headers: { ...headers, 'last-event-id': '-5' },
        });
        const body = await res.text();
        expect(body).not.toMatch(/undefined/);
        expect(body.startsWith('id: 0\n')).toBe(true);
      },
      store,
      workflows,
    );
  });

  it('accepts a start without input and a signal without payload', async () => {
    const workflows: Record<string, WorkflowFn> = { w: async (ctx) => ctx.waitSignal('go') };
    await withServer(
      async (base) => {
        const headers = { 'x-api-key': 'k' };
        const post = (path: string, body: unknown) =>
          fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
        expect((await post('/workflows', { type: 'w', id: 'b' })).status).toBe(201);
        expect((await post('/workflows/b/signal', { name: 'go' })).status).toBe(202);
      },
      new MemoryStore(),
      workflows,
    );
  });
});
