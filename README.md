# Shop API

A minimal learning project for practicing API and SQL testing.
Built with Node.js 24, TypeScript, Fastify, and PostgreSQL (raw SQL via `pg`).

---

## Starting and stopping

```bash
# Build and start both the API and the database
docker compose up --build -d

# View live logs
docker compose logs -f

# Stop and remove the containers (data volume is preserved)
docker compose down

# Stop and also delete the database volume (full reset)
docker compose down -v
```

The API is available at `http://localhost:3001` once both containers are running. Only the `db` service has a Docker healthcheck (`pg_isready`); the `api` service waits for `db` to be healthy before starting, but has no healthcheck of its own. In practice the API is ready within a couple of seconds of the `api` container starting.

---

## Endpoints — curl examples

### GET /health

```bash
curl -s http://localhost:3001/health | jq
# { "status": "ok" }
```

### GET /products

```bash
curl -s http://localhost:3001/products | jq
```

Expected response:

```json
[
  { "id": 1, "name": "Backpack",   "priceCents": 2999 },
  { "id": 2, "name": "Bike Light", "priceCents": 999  }
]
```

### POST /orders — create an order

```bash
curl -s -X POST http://localhost:3001/orders \
  -H 'Content-Type: application/json' \
  -d '{
    "customerId": 1,
    "items": [
      { "productId": 1, "quantity": 2 },
      { "productId": 2, "quantity": 1 }
    ]
  }' | jq
```

Expected response (201):

```json
{
  "id": 1,
  "customerId": 1,
  "items": [
    { "productId": 1, "quantity": 2, "unitPriceCents": 2999, "lineTotalCents": 5998 },
    { "productId": 2, "quantity": 1, "unitPriceCents": 999,  "lineTotalCents": 999  }
  ],
  "totalCents": 6997
}
```

### GET /orders/:id — retrieve an order

```bash
curl -s http://localhost:3001/orders/1 | jq
```

Same shape as the POST response above.

### Validation error — quantity 0

```bash
curl -s -X POST http://localhost:3001/orders \
  -H 'Content-Type: application/json' \
  -d '{ "customerId": 1, "items": [{ "productId": 1, "quantity": 0 }] }' | jq
```

Expected response (400):

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "body/items/0/quantity must be >= 1"
  }
}
```

### Validation error — duplicate productId

```bash
curl -s -X POST http://localhost:3001/orders \
  -H 'Content-Type: application/json' \
  -d '{
    "customerId": 1,
    "items": [
      { "productId": 1, "quantity": 1 },
      { "productId": 1, "quantity": 2 }
    ]
  }' | jq
```

Expected response (400):

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Duplicate productId in items — each product must appear at most once per order"
  }
}
```

### Not-found error — unknown product

```bash
curl -s -X POST http://localhost:3001/orders \
  -H 'Content-Type: application/json' \
  -d '{ "customerId": 1, "items": [{ "productId": 999, "quantity": 1 }] }' | jq
```

Expected response (404):

```json
{
  "error": {
    "code": "NOT_FOUND",
    "message": "Product 999 not found"
  }
}
```

### Malformed order id

```bash
curl -s http://localhost:3001/orders/abc | jq
```

Expected response (400):

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Order id must be a positive integer, got: abc"
  }
}
```

### GET /metrics — Prometheus exposition format

```bash
curl http://localhost:3001/metrics
```

Returns the current metric values as plain text in Prometheus exposition format (`Content-Type: text/plain; version=0.0.4; charset=utf-8`). The response does not depend on PostgreSQL — metrics are served even if the database is unreachable.

This endpoint exposes two custom metrics:

| Metric | Type | Description |
|---|---|---|
| `shop_api_http_requests_total` | Counter | Total completed HTTP requests |
| `shop_api_http_request_duration_seconds` | Histogram | Request duration in seconds |

Both metrics carry three labels:

| Label | Example values | Notes |
|---|---|---|
| `method` | `GET`, `POST` | HTTP method |
| `route` | `/products`, `/orders/:id`, `/orders`, `unmatched` | Route template, never the real path with ids |
| `status_code` | `200`, `400`, `404` | HTTP response status |

`/metrics` and `/health` themselves are excluded from these metrics so readiness probes and scraping do not skew the numbers.

**Metrics are kept in in-process memory and reset on every container restart.** There is no persistence and no Prometheus or Grafana deployed at this stage — the application merely exposes the endpoint for a future scraper to consume.

---

## Connecting to PostgreSQL directly

| Setting  | Value       |
|----------|-------------|
| Host     | `127.0.0.1` |
| Port     | `5433`      |
| User     | `shopuser`  |
| Password | `shoppass`  |
| Database | `shopdb`    |

Using psql from the host (requires psql installed locally):

```bash
psql -h 127.0.0.1 -p 5433 -U shopuser -d shopdb
```

Via Docker Compose (no local psql needed):

```bash
docker compose exec db psql -U shopuser -d shopdb
```

---

## Useful SQL queries

### JOIN: show an order with its customer and line items

```sql
SELECT
  o.id              AS order_id,
  c.name            AS customer_name,
  p.name            AS product_name,
  oi.quantity,
  oi.unit_price_cents,
  oi.quantity * oi.unit_price_cents AS line_total_cents
FROM orders o
JOIN customers c    ON c.id = o.customer_id
JOIN order_items oi ON oi.order_id = o.id
JOIN products p     ON p.id = oi.product_id
WHERE o.id = 1;
```

### GROUP BY: count orders per customer

```sql
SELECT
  c.id,
  c.name,
  COUNT(o.id) AS order_count
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id
GROUP BY c.id, c.name
ORDER BY c.id;
```

---

## Resetting data for this project only

**Option 1 — delete the Docker volume (safest full reset):**

```bash
docker compose down -v
docker compose up --build -d
```

The init scripts re-run automatically on first start against an empty database, restoring the schema and seed data.

**Option 2 — truncate tables without touching other databases:**

Connect to `shopdb` and run:

```sql
-- Truncates all tables in dependency order and resets sequences.
TRUNCATE order_items, orders RESTART IDENTITY CASCADE;
-- Restore seed data
INSERT INTO customers (id, name) VALUES (1, 'Test Customer') ON CONFLICT DO NOTHING;
INSERT INTO products  (id, name, price_cents) VALUES (1, 'Backpack', 2999), (2, 'Bike Light', 999) ON CONFLICT DO NOTHING;
```

Both options affect only the `shopdb` database inside the `shop_api_db` container and the `shop_api_pgdata` named volume — no other projects are touched.

---

## Project structure

```
shop-api/
├── src/
│   ├── server.ts               # Entry point: starts the HTTP listener
│   ├── app.ts                  # Builds and configures the Fastify instance
│   ├── db/
│   │   ├── pool.ts             # Shared pg Pool (one per process)
│   │   └── queries.ts          # All SQL: products, customers, orders
│   ├── metrics/
│   │   └── registry.ts         # Per-app prom-client Registry + metric definitions
│   ├── hooks/
│   │   └── requestMetrics.ts   # onRequest/onResponse hooks that record metrics
│   ├── routes/
│   │   ├── health.ts           # GET /health
│   │   ├── products.ts         # GET /products
│   │   ├── orders.ts           # POST /orders, GET /orders/:id
│   │   └── metrics.ts          # GET /metrics
│   └── plugins/
│       └── errorHandler.ts     # Global Fastify error handler
├── sql/
│   ├── schema.sql              # DDL: tables, constraints, keys
│   └── seed.sql                # Initial customers and products
├── docs/
│   └── openapi.yaml            # Full API contract
├── Dockerfile                  # Multi-stage: build (tsc) + runtime
├── docker-compose.yml          # API + PostgreSQL services
├── docker-compose.monitoring.yml  # Opt-in: Prometheus + Grafana
├── docker-compose.logging.yml     # Opt-in: OpenSearch + Dashboards
├── .env.example                # Default environment variables
├── tsconfig.json               # TypeScript strict mode
├── eslint.config.js            # ESLint flat config
└── README.md
```

## Request path

1. **HTTP arrives** at Fastify (Node.js listener, `src/server.ts`).
2. **Fastify routes** (`src/routes/*.ts`) match the method + path, run JSON Schema validation on the body/params (Fastify built-in, powered by Ajv).
3. **Route handler** calls a function in `src/db/queries.ts`.
4. **`queries.ts`** acquires a client from the shared `Pool` (`src/db/pool.ts`), runs one or more `pool.query()` / `client.query()` calls.
5. For `POST /orders` a **database transaction** (`BEGIN` / `COMMIT` / `ROLLBACK`) is opened on the client so the order row and all item rows are written atomically.
6. The result is returned up the call stack; the route sends the JSON response.
7. Any thrown error propagates to the **global error handler** (`src/plugins/errorHandler.ts`), which maps known error codes to HTTP status codes without leaking internals.

---

## Monitoring stack (Prometheus + Grafana)

The monitoring stack is **opt-in** and lives in a separate override file. Plain `docker compose up` starts only the API and PostgreSQL — no Prometheus, no Grafana. The monitoring containers are added only when you explicitly pass both compose files.

### Starting and stopping

```bash
# Start the full stack (API + DB + Prometheus + Grafana)
docker compose -f docker-compose.yml -f docker-compose.monitoring.yml up --build -d

# Stop everything — containers removed, all volumes preserved (normal stop)
docker compose -f docker-compose.yml -f docker-compose.monitoring.yml down

# Start ONLY the base stack (api + db) — monitoring is NOT started
docker compose up --build -d
```

> **⚠ Destructive wipe — erases ALL data including the PostgreSQL database:**
> Only run this if you intentionally want to delete every named volume for this project
> (Postgres data, Prometheus history, and Grafana state) and start completely fresh.
> ```bash
> docker compose -f docker-compose.yml -f docker-compose.monitoring.yml down -v
> ```

### UI addresses and credentials

| Service    | URL                       | Credentials          |
|------------|---------------------------|----------------------|
| Prometheus | http://localhost:9090     | (no login)           |
| Grafana    | http://localhost:3000     | admin / admin        |

Grafana auto-provisions the Prometheus datasource and the Shop API dashboard on first start — no manual click-through required.

### Running the demo traffic script

The script sends read-only and invalid requests in a loop for ~90 seconds (18 iterations × 5 s sleep), which spans at least 18 Prometheus scrape cycles. It does not create or modify any data.

```bash
# From the project root
bash scripts/demo-traffic.sh

# Target a different API base if needed (default: http://localhost:3001)
API_BASE=http://localhost:3001 bash scripts/demo-traffic.sh
```

### Dashboard panels

The provisioned **Shop API** dashboard contains four panels:

1. **API /metrics scrape availability** (`up{job="shop-api"}`)
   Shows whether Prometheus can reach the API's `/metrics` endpoint: 1 = reachable, 0 = not reachable. This reflects `/metrics` endpoint availability **only** — it does **not** indicate whether PostgreSQL is reachable. The API serves `/metrics` even when the database is down, so these two things are independent.

2. **HTTP request rate by route (req/s)**
   Per-second rate of completed requests over the last 1 minute, broken down by route template (e.g. `/products`, `/orders/:id`). The `route` label is always the template, never a path with a real id.

3. **Error rate — 4xx and 5xx responses (req/s)**
   Per-second rate of error responses over the last 1 minute, grouped by HTTP status code. Only 4xx and 5xx are included; 2xx responses do not appear here.

4. **p95 request duration by route (seconds)**
   95th-percentile request duration in seconds, computed from histogram buckets over the last 1 minute, broken down by route template. When there is no recent traffic, this panel correctly shows no data rather than fabricating a value.

### Volume reference

| Volume name                | Holds                                         |
|----------------------------|-----------------------------------------------|
| `shop_api_pgdata`          | PostgreSQL data files for the shop database   |
| `shop_api_prometheus_data` | Prometheus time-series data (TSDB)            |
| `shop_api_grafana_data`    | Grafana state: users, preferences, annotations |

### In-process counters vs. Prometheus history

**API in-process counters** (`shop_api_http_requests_total`, etc.) live in the API process's memory. They start at zero when the container starts and are lost when the container stops or restarts. Hitting `GET /metrics` reads these in-memory values at that instant.

**Prometheus's scraped history** is written to `shop_api_prometheus_data` (a named Docker volume) every 5 seconds. It survives an API restart: if the API restarts and its counters reset to zero, Prometheus records that reset as a counter discontinuity (a drop to zero followed by new increments). The historical data already scraped before the restart stays in Prometheus's storage and remains queryable. This means `rate()` and `increase()` queries in Grafana correctly handle counter resets and continue to show sensible values after an API restart.

---

## Log exploration stack (OpenSearch + OpenSearch Dashboards)

The log exploration stack is **opt-in** and lives in a separate override file. It can be used alone alongside the base stack, or combined with the monitoring override.

### Starting and stopping

```bash
# Start base stack + logs only
docker compose -f docker-compose.yml -f docker-compose.logging.yml up --build -d

# Start base stack + monitoring + logs (all together)
docker compose -f docker-compose.yml -f docker-compose.monitoring.yml -f docker-compose.logging.yml up --build -d

# Stop (containers removed, all data volumes preserved — normal stop)
docker compose -f docker-compose.yml -f docker-compose.monitoring.yml -f docker-compose.logging.yml down

# Start ONLY the base stack — no logging, no monitoring
docker compose up --build -d
```

> **⚠ Destructive wipe — erases ALL data including PostgreSQL, Prometheus, OpenSearch:**
> ```bash
> docker compose -f docker-compose.yml -f docker-compose.monitoring.yml -f docker-compose.logging.yml down -v
> ```

### UI addresses

| Service                   | URL                       | Credentials  |
|---------------------------|---------------------------|--------------|
| OpenSearch API            | http://localhost:9200     | (no auth)    |
| OpenSearch Dashboards     | http://localhost:5601     | (no login)   |

Security is disabled on both — this is a local learning setup only.

### Running the log import script

The import script reads the API container's JSON logs via `docker logs`, parses each pino log line, and bulk-upserts the results into OpenSearch. Re-running for the same or overlapping time window is safe — a stable document ID is derived from the event's own intrinsic data (container name + Docker's nanosecond-precision timestamp + raw log content), so the same source event always maps to the same document ID regardless of which time window captures it. A re-import re-indexes (overwrites) each document under its same ID — the content is identical, so the index state is unchanged, but OpenSearch does perform an overwrite, not a skip.

```bash
# Import the last hour of logs (default)
bash scripts/import-logs.sh

# Import the last 30 minutes
bash scripts/import-logs.sh --since 30m

# Import since a specific time
bash scripts/import-logs.sh --since 2026-12-01T00:00:00

# Preview what would be sent without actually indexing
bash scripts/import-logs.sh --since 10m --dry-run
```

The script automatically creates the index with correct field mappings (so `@timestamp` sorts correctly) and creates the index pattern in Dashboards on first run. If Dashboards is not running, it skips that step and continues.

Fields indexed per log line (when present):

| Field | Type | Example |
|---|---|---|
| `@timestamp` | date | `2026-12-06T11:19:38.347Z` |
| `level` | keyword | `info`, `error` |
| `msg` | text | `request completed` |
| `method` | keyword | `GET`, `POST` |
| `url` | keyword | `/orders/999999` |
| `status_code` | integer | `404` |
| `response_time_ms` | float | `3.1` |
| `req_id` | keyword | `req-5za` |
| `err_type` / `err_message` / `err_code` | text/keyword | error details when present |

Before indexing, the parser masks known secret fields (`password`, `token`, `authorization`, `secret`, `apiKey`, etc.) recursively. It also masks secret assignments inside text messages, including embedded JSON such as `payload: {"password":"..."}`, and credentials in `Authorization: <scheme> <value>` header strings. Surrounding message text and useful event fields are preserved. This covers the supported formats, not arbitrary secrets without a recognizable field or header.

### Searching logs in Discover

1. Open http://localhost:5601
2. Navigate to **Discover** in the left sidebar
3. Select the `shop-api-logs` index pattern from the dropdown
4. Set the time range to match your import window (e.g. "Last 1 hour")
5. Use the search bar for queries, e.g.:
   - `status_code: 400` — validation errors
   - `status_code: 404` — not-found responses
   - `level: error` — application errors
   - `msg: "request completed" AND status_code >= 400` — all error responses

### Volume reference (all stacks)

| Volume name                  | Holds                                           |
|------------------------------|-------------------------------------------------|
| `shop_api_pgdata`            | PostgreSQL data files for the shop database     |
| `shop_api_prometheus_data`   | Prometheus time-series data (TSDB)              |
| `shop_api_grafana_data`      | Grafana state: users, preferences, annotations  |
| `shop_api_opensearch_data`   | OpenSearch index data (imported log documents)  |

## PostgreSQL rollback integration test

Requires a reachable test PostgreSQL server and a role with `CREATEDB` permission.
Use a test server, not production. No running HTTP API is required.
The test creates a uniquely named database from `sql/schema.sql`, uses a pool with
one connection, and drops only that database in `finally`. Existing databases and
rows are not changed. Cleanup errors fail the test; a forcibly interrupted process
may leave its `shop_rollback_<uuid>` database for manual cleanup.

```bash
npm ci
# Set PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE for your test server.
# PGDATABASE is an existing database used only to create/drop the isolated test database.
npm run check
npm run test:integration
```

The test calls the real `createOrder` directly, bypassing HTTP validation. It records
successful order/first-item INSERTs and PostgreSQL CHECK error `23514` on the second
item (`quantity: 0`), then checks the same backend connection for no partial rows,
an unchanged control order, and a successful subsequent order. SQL observation and
pool settings exist only in the test. This does not change the HTTP contract.

To check sensitivity, temporarily remove only the `ROLLBACK` in `createOrder`'s catch
block and rerun the integration test. It must fail with `25P02` on the next
`SELECT pg_backend_pid()` after the connection returns to the pool. Restore the
source in a `finally` block and rerun both checks and the integration test.
