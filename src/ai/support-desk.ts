import pg from 'pg';
import { log } from '../log.js';

export interface Reply {
  to: string;
  body: string;
}

export type OrderLookup =
  { orderId: string; found: true; status: string } | { orderId: string; found: false };

/** Where the support-ticket agent keeps its side effects. */
export interface SupportDesk {
  claim(ticketId: string): Promise<void>;
  release(ticketId: string): Promise<void>;
  /** Stores a reply once per idempotency key, however often it is retried. */
  send(idempotencyKey: string, reply: Reply): Promise<void>;
  lookupOrder(orderId: string): Promise<OrderLookup>;
}

/** Keeps everything in this process. For tests and the in-memory examples. */
export class MemoryDesk implements SupportDesk {
  readonly claimed = new Set<string>();
  readonly outbox = new Map<string, Reply>();

  constructor(readonly orders = new Map<string, string>()) {}

  async claim(ticketId: string): Promise<void> {
    this.claimed.add(ticketId);
  }

  async release(ticketId: string): Promise<void> {
    this.claimed.delete(ticketId);
  }

  async send(idempotencyKey: string, reply: Reply): Promise<void> {
    if (!this.outbox.has(idempotencyKey)) this.outbox.set(idempotencyKey, reply);
  }

  async lookupOrder(orderId: string): Promise<OrderLookup> {
    const status = this.orders.get(orderId);
    return status ? { orderId, found: true, status } : { orderId, found: false };
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS support_orders (
  order_id text PRIMARY KEY, status text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS support_claims (
  ticket_id text PRIMARY KEY, claimed_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS support_outbox (
  idempotency_key text PRIMARY KEY, recipient text NOT NULL, body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now());
`;

/**
 * Shared by every worker process. Orders are read from support_orders, which
 * your order system fills. Replies go to support_outbox for a mailer to send.
 */
export class PostgresDesk implements SupportDesk {
  private pool: pg.Pool;

  constructor(url: string) {
    this.pool = new pg.Pool({ connectionString: url });
    this.pool.on('error', (err) => log.error({ err }, 'idle database client failed'));
  }

  async migrate(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Same lock as the engine schema, so concurrent start-ups do not race.
      await client.query('SELECT pg_advisory_xact_lock(727272)');
      await client.query(SCHEMA);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async claim(ticketId: string): Promise<void> {
    await this.pool.query(
      'INSERT INTO support_claims (ticket_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [ticketId],
    );
  }

  async release(ticketId: string): Promise<void> {
    await this.pool.query('DELETE FROM support_claims WHERE ticket_id=$1', [ticketId]);
  }

  async send(idempotencyKey: string, reply: Reply): Promise<void> {
    await this.pool.query(
      `INSERT INTO support_outbox (idempotency_key, recipient, body) VALUES ($1,$2,$3)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [idempotencyKey, reply.to, reply.body],
    );
  }

  async lookupOrder(orderId: string): Promise<OrderLookup> {
    const { rows } = await this.pool.query<{ status: string }>(
      'SELECT status FROM support_orders WHERE order_id=$1',
      [orderId],
    );
    const status = rows[0]?.status;
    return status ? { orderId, found: true, status } : { orderId, found: false };
  }
}
