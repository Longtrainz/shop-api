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
