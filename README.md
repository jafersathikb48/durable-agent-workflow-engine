# Durable Agent Workflow Engine

[![CI](https://img.shields.io/github/actions/workflow/status/jafersathikb48/durable-agent-workflow-engine/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/jafersathikb48/durable-agent-workflow-engine/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=flat-square)](LICENSE) ![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white) ![Node.js](https://img.shields.io/badge/Node.js-22.12%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white) ![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?style=flat-square&logo=postgresql&logoColor=white)

A small Temporal-style workflow engine for long-running AI agent jobs, written in TypeScript on top of PostgreSQL.

Agent workflows call slow, expensive and flaky services, and they often sit for hours waiting for someone to approve a result. A plain script loses its place when the process crashes and may repeat side effects. I wanted to see what it takes to fix that properly, so this engine writes every step to an append-only history, replays that history to resume after a crash, and can pause until a person approves.

<img src="docs/images/workflow-timeline.png" alt="Web timeline showing a support-ticket workflow awaiting approval">

## What's in it

- Event-sourced history with deterministic replay, plus a detector that catches workflow code that changed under a running workflow
- Activities with retries, exponential backoff with jitter, timeouts, heartbeats and idempotency keys
- Saga compensation, durable timers, signals, queries, cancellation and human approval
- A PostgreSQL task queue (`FOR UPDATE SKIP LOCKED`, leases, advisory-lock leader election, graceful shutdown)
- Per-tenant API keys, rate limit and running-workflow quota, enforced in PostgreSQL so they hold across API processes
- A support-ticket agent that does tool calling through the Anthropic Messages API, or an offline rule-based model when no key is set. It has a token and cost budget, waits for human approval and keeps an audit trail. Ticket claims, replies and order lookups live in PostgreSQL.
- REST + Server-Sent Events API, a web timeline page and a typed TypeScript client
- OpenTelemetry traces, Prometheus metrics, a Grafana dashboard and JSON logs

Stack: TypeScript (ES2022, ES modules) on Node.js 22.12+ (the Docker image uses Node 24), PostgreSQL 16 via `pg`, zod, OpenTelemetry, prom-client, pino, Vitest, ESLint and Prettier. Tests can also run on an in-memory store.

## How it works

```mermaid
flowchart LR
  UI[Web UI / SDK] -->|REST + SSE| API
  API --> DB[(PostgreSQL: history, tasks, limits)]
  W1[Worker 1] <-->|claim and commit| DB
  W2[Worker 2] <-->|claim and commit| DB
  W1 --> LLM[LLM provider]
  API -.-> J[Jaeger]
  W1 -.-> J
  P[Prometheus] -.-> API
  P -.-> W1
  G[Grafana] --> P
```

Starting a workflow stores a `WorkflowStarted` event and a workflow task in one transaction. A worker claims the task, replays the workflow function against the stored history and gets back whatever new steps it needs (activities or timers). Those events and tasks are only committed if the history hasn't grown in the meantime; if it has, the worker replays again (optimistic concurrency).

Activity tasks run under a lease that the worker keeps renewing while it's healthy. If the worker dies, the lease runs out and another worker picks the task up. Activity results, timer firings and signals get appended to the history and wake the workflow again, until it completes, fails or is cancelled. Failed and cancelled workflows run their compensations first.

```text
src/            engine, stores, worker, scheduler
src/ai/         LLM providers, budget, support-ticket agent and its PostgreSQL support desk
src/api/        REST + SSE server, audit
src/sdk/        typed definitions and HTTP client
src/ui/         web timeline
examples/       order saga and support-ticket client
scripts/        chaos and load tests
test/           engine, agent, API, configuration and operations tests
ops/            Prometheus and Grafana configuration
docs/adr/       architecture decision records
```

## Running it

You need Node.js 22.12 or later, and either Docker with Compose or a PostgreSQL server you can reach.

With Docker Compose:

```bash
git clone https://github.com/jafersathikb48/durable-agent-workflow-engine.git
cd durable-agent-workflow-engine
npm install
docker compose up -d --build
npm run ticket          # starts a support ticket and approves the draft
```

The web UI and API are on http://localhost:3000 (key `dev-key`), Grafana on :3001, Prometheus on :9090 and Jaeger on :16686. The credentials in `docker-compose.yml` are only for local use, which is why every port is bound to `127.0.0.1`.

Without Docker, start PostgreSQL and run the API and a worker in two terminals:

```bash
export DATABASE_URL=postgres://postgres:pg@localhost:5432/postgres
export API_KEYS=dev-key:acme
npm run api
```

```bash
export DATABASE_URL=postgres://postgres:pg@localhost:5432/postgres
npm run worker
```

(In PowerShell use `$env:DATABASE_URL = "postgres://..."` instead of `export`.)

If you just want to see the engine without a database, `npm run demo` runs an order saga on the in-memory store. Its `ship` activity fails on purpose every time, so after three attempts the workflow undoes the charge and the reservation.

### Configuration

Everything comes from environment variables; there's no `.env` loading in the processes themselves. `.env.example` lists them all. Docker Compose does substitute `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL` from your shell or a `.env` file next to `docker-compose.yml`.

| Variable | Used by | Default | Purpose |
|---|---|---|---|
| `DATABASE_URL` | API, worker | required | PostgreSQL connection string; tables are created on start-up |
| `API_KEYS` | API | required | Comma-separated `key:tenant` pairs |
| `PORT` | API | `3000` | HTTP port |
| `LOG_LEVEL` | API, worker | `info` | pino log level |
| `WORKER_CONCURRENCY` | worker | `4` | Task loops per worker process |
| `LEASE_MS` | worker | `30000` | Task lease in milliseconds |
| `METRICS_PORT` | worker | none | Serve Prometheus metrics on this port |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | API, worker | none | Export traces over OTLP/HTTP |
| `ANTHROPIC_API_KEY` | worker | none | Use the Anthropic Messages API for the agent |
| `ANTHROPIC_MODEL` | worker | `claude-sonnet-5-5` | Model id used with the key |
| `API_URL` | `npm run ticket` | `http://localhost:3000` | API base URL for the example client |
| `API_KEY` | `npm run ticket` | `dev-key` | API key for the example client |
| `ORDER_ID` | `npm run ticket` | `12345` | Order id put into the sample ticket |

Numeric variables have to be positive integers, or the process exits at start-up with an error.

Without `ANTHROPIC_API_KEY` the agent falls back to `RuleBasedProvider`. It doesn't understand language at all: it labels a ticket `billing` if it mentions a refund, charge, invoice, payment or reimbursement (otherwise `general`), calls `lookupOrder` once if the ticket has an order id, and fills in a reply template. Token counts in this mode are estimated at 4 characters per token, so the budget numbers are rough.

## API

Every endpoint except `/`, `/healthz` and `/metrics` needs an `x-api-key` header, and workflows are scoped to the key's tenant. Each tenant gets 600 requests a minute and up to 1,000 running workflows. Those are the defaults of `createApi` (its `limits` option), not environment variables.

| Method | Path | What it does |
|---|---|---|
| `POST` | `/workflows` | Start a workflow: `{ "type", "input", "id"? }`. Reusing an id returns the existing run |
| `GET` | `/workflows` | The tenant's 100 most recent workflows |
| `GET` | `/workflows/:id` | Status, result and any pending approval |
| `GET` | `/workflows/:id/history` | Raw event history |
| `GET` | `/workflows/:id/audit` | Every activity call, including LLM requests and tool calls |
| `GET` | `/workflows/:id/events` | SSE stream of the history; resumes after `Last-Event-ID` |
| `GET` | `/workflows/:id/query/:name` | Run a query such as `stage`, `usage` or `pendingApproval` |
| `POST` | `/workflows/:id/signal` | Send `{ "name", "payload" }` (`approval` is reserved for the approve endpoint) |
| `POST` | `/workflows/:id/approve` | Approve or reject a draft: `{ "approved", "by", "comment"? }` |
| `POST` | `/workflows/:id/cancel` | Request cancellation; repeats are ignored |

Errors come back as `{ "error": "..." }` with 400 (validation), 401 (bad key), 404 (unknown workflow, route or query), 405 (wrong method on `/workflows`), 409 (not running or not waiting for approval), 413 (body over 64 KiB), 429 (rate limit or quota) or 500.

```bash
H='x-api-key: dev-key'
curl -H "$H" -d '{"type":"support-ticket-agent","id":"t1","input":{"ticketId":"bitext-17","customerEmail":"customer@example.com","text":"I bought the same item twice, cancel order 12345"}}' localhost:3000/workflows
curl -H "$H" localhost:3000/workflows/t1
curl -H "$H" localhost:3000/workflows/t1/audit
curl -H "$H" localhost:3000/workflows/t1/query/usage
curl -H "$H" -d '{"approved":true,"by":"lead"}' localhost:3000/workflows/t1/approve
curl -H "$H" -N localhost:3000/workflows/t1/events
```

Or open http://localhost:3000, enter the key, and follow and approve workflows from the timeline page.

### Support desk tables

The worker creates three tables next to the engine's own. `support_orders` (`order_id`, `status`) is meant to be filled by your order system and is what the `lookupOrder` tool reads. `support_claims` holds tickets the agent is working on, and `support_outbox` gets one row per approved reply (per idempotency key) for a mailer to send.

To get a successful lookup in the example, add the order first:

```bash
docker compose exec postgres psql -U postgres -c "INSERT INTO support_orders (order_id, status) VALUES ('12345', 'processing')"
```

The sample tickets in `examples/ticket.ts` and on the web page are real customer messages from the [Bitext customer-support dataset](https://huggingface.co/datasets/bitext/Bitext-customer-support-llm-chatbot-training-dataset) (CDLA-Sharing-1.0). The example swaps the dataset's order-number placeholder for `ORDER_ID`.

The ticket input also takes `approvalTimeoutMs`. Without it, a draft waits 24 hours for a decision and then the workflow ends as `expired`.

## Writing a workflow

Workflow code decides what happens next and activities do the actual work. Here's the saga from `examples/order.ts`:

```ts
const order: WorkflowFn = async (ctx, input: { id: string }) => {
  await ctx.activity('reserve', input);
  ctx.addCompensation(() => ctx.activity('release', input));
  await ctx.activity('charge', input);
  ctx.addCompensation(() => ctx.activity('refund', input));
  await ctx.activity('ship', input, { retry: { maxAttempts: 3, initialMs: 100 } });
};
```

By default an activity gets 3 attempts, with backoff starting at 1 second and doubling up to 60 seconds, plus jitter. You can override `retry`, `timeoutMs` and `heartbeatTimeoutMs` per call.

For typed inputs and activity calls there's `defineWorkflow`, `registry` and `proxyActivities` in `src/sdk/define.ts`, and `HttpClient` in `src/sdk/http-client.ts` uses the same definitions to call the API. `examples/ticket.ts` uses the client end to end.

Workflow code has to stay deterministic: take time from `ctx.now()` and randomness from `ctx.random()`, do all I/O in activities, only await promises the context created, and don't reorder steps for workflows that are already running. The detector compares step types and activity names (and steps that were never reached), but not activity inputs or timer durations.

## Scripts and tests

`npm run api`, `npm run worker` (also runs the leader-elected scheduler), `npm run ticket` and `npm run demo` start things. `npm run build` compiles to `dist/` and copies the web page. `npm run typecheck`, `npm run lint`, `npm run format:check` and `npm test` do what they say, and `make check` runs all four. The Makefile also has `install`, `up`, `down`, `example`, `chaos` and `load`.

```bash
npm test                                   # in-memory store
DATABASE_URL=postgres://... npm test       # also runs the suite against PostgreSQL
npm run chaos                              # needs DATABASE_URL
npm run load                               # needs DATABASE_URL
```

`chaos` starts several workers and SIGKILLs random ones while workflows run, then checks that nothing was lost, no history was duplicated, and every effect happened once per idempotency key. `load` starts workflows up front and prints completion count, throughput and p50/p95 latency. Both take `COUNT` (and `load` takes `WORKERS`). The numbers depend on the machine, so they're printed at the end of each run rather than written down here.

## Design notes

Execution is at-least-once, not exactly-once. A worker can crash after an external effect but before recording it, and then the activity runs again. Every attempt gets the same idempotency key, so the receiving service can use it to apply the effect only once. The history itself records each completion once.

LLM calls are recorded in the history because the model isn't deterministic and costs money. On replay the stored response is read back instead of calling the model again.

The support agent's budget defaults to 20,000 tokens and $0.50 per workflow. A call is refused once the limit is hit, so the last allowed call can go over a little. Failed attempts don't count. Costs use the [published Claude Sonnet 5.5 prices](https://platform.claude.com/docs/en/about-claude/pricing) of $2 per million input tokens and $10 per million output tokens (December 2026). For another model or different rates, change `DEFAULT_BUDGET` in `src/ai/support-ticket.ts`.

The reasoning behind the bigger decisions is in [`docs/adr`](docs/adr).

## Limitations

- One PostgreSQL instance, no sharding
- The full history is replayed on every decision; there are no snapshots or continue-as-new
- No workflow versioning
- Replies go to the `support_outbox` table; actually emailing them is left to a separate mailer
- `support_orders` has to be filled by your order system, and unknown order ids come back as not found
- `/metrics` has no auth, so don't expose that port
- The rate limit is a fixed window, so a short burst can reach twice the limit
- Activity results aren't size-limited

## License

[MIT](LICENSE). Made by [Jafer Sathik B](https://github.com/jafersathikb48).
