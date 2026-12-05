/**
 * All database access lives here.
 * Routes call these functions; this module is the only place that talks to pg.
 */
import { PoolClient } from 'pg';
import { pool } from './pool';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Product {
  id: number;
  name: string;
  priceCents: number;
}

export interface Customer {
  id: number;
  name: string;
}

export interface OrderItem {
  productId: number;
  quantity: number;
  unitPriceCents: number;
  lineTotalCents: number;
}

export interface Order {
  id: number;
  customerId: number;
  items: OrderItem[];
  totalCents: number;
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

/** Returns true if the pool can reach the database. */
export async function checkDbReachable(): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------

export async function getAllProducts(): Promise<Product[]> {
  const result = await pool.query<{ id: number; name: string; price_cents: number }>(
    'SELECT id, name, price_cents FROM products ORDER BY id'
  );
  return result.rows.map(row => ({
    id: row.id,
    name: row.name,
    priceCents: row.price_cents,
  }));
}

/** Fetches multiple products by id in one query. Returns only the found rows. */
export async function getProductsByIds(
  client: PoolClient,
  ids: number[]
): Promise<Map<number, Product>> {
  const result = await client.query<{ id: number; name: string; price_cents: number }>(
    'SELECT id, name, price_cents FROM products WHERE id = ANY($1::int[])',
    [ids]
  );
  const map = new Map<number, Product>();
  for (const row of result.rows) {
    map.set(row.id, { id: row.id, name: row.name, priceCents: row.price_cents });
  }
  return map;
}

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------

export async function getCustomerById(
  client: PoolClient,
  id: number
): Promise<Customer | null> {
  const result = await client.query<{ id: number; name: string }>(
    'SELECT id, name FROM customers WHERE id = $1',
    [id]
  );
  if (result.rows.length === 0) return null;
  return { id: result.rows[0].id, name: result.rows[0].name };
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

export interface CreateOrderItem {
  productId: number;
  quantity: number;
}

// PostgreSQL INTEGER columns hold values up to 2147483647.
// Any id above this cannot exist in a SERIAL/INTEGER primary key column,
// so we treat it as not found rather than forwarding it to the DB where it
// would throw a range error and surface as a 500.
const PG_INT_MAX = 2_147_483_647;

function assertPgIntRange(value: number, label: string): void {
  if (value > PG_INT_MAX) {
    const err: NodeJS.ErrnoException = new Error(`${label} ${value} not found`);
    err.code = 'NOT_FOUND';
    throw err;
  }
}

/**
 * Creates an order and its items inside a single transaction.
 * Throws if the customer or any product is not found.
 * Returns the full order shape on success.
 */
export async function createOrder(
  customerId: number,
  items: CreateOrderItem[]
): Promise<Order> {
  // Guard out-of-range ids before opening any DB connection.
  // Values above PG_INT_MAX cannot exist in an INTEGER primary key column.
  assertPgIntRange(customerId, 'Customer');
  for (const item of items) {
    assertPgIntRange(item.productId, 'Product');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Verify customer exists
    const customer = await getCustomerById(client, customerId);
    if (customer === null) {
      const err: NodeJS.ErrnoException = new Error(`Customer ${customerId} not found`);
      err.code = 'NOT_FOUND';
      throw err;
    }

    // Verify all products exist and lock their prices
    const productIds = items.map(i => i.productId);
    const productMap = await getProductsByIds(client, productIds);
    for (const item of items) {
      if (!productMap.has(item.productId)) {
        const err: NodeJS.ErrnoException = new Error(`Product ${item.productId} not found`);
        err.code = 'NOT_FOUND';
        throw err;
      }
    }

    // Insert order row
    const orderResult = await client.query<{ id: number }>(
      'INSERT INTO orders (customer_id) VALUES ($1) RETURNING id',
      [customerId]
    );
    const orderId = orderResult.rows[0].id;

    // Insert order items
    const orderItems: OrderItem[] = [];
    for (const item of items) {
      const product = productMap.get(item.productId)!;
      const unitPriceCents = product.priceCents;
      const lineTotalCents = unitPriceCents * item.quantity;
      await client.query(
        `INSERT INTO order_items (order_id, product_id, quantity, unit_price_cents)
         VALUES ($1, $2, $3, $4)`,
        [orderId, item.productId, item.quantity, unitPriceCents]
      );
      orderItems.push({ productId: item.productId, quantity: item.quantity, unitPriceCents, lineTotalCents });
    }

    await client.query('COMMIT');

    const totalCents = orderItems.reduce((sum, i) => sum + i.lineTotalCents, 0);
    return { id: orderId, customerId, items: orderItems, totalCents };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Fetches an order with its items by id.
 * Returns null if the order does not exist.
 */
export async function getOrderById(id: number): Promise<Order | null> {
  const orderResult = await pool.query<{ id: number; customer_id: number }>(
    'SELECT id, customer_id FROM orders WHERE id = $1',
    [id]
  );
  if (orderResult.rows.length === 0) return null;

  const orderRow = orderResult.rows[0];

  const itemsResult = await pool.query<{
    product_id: number;
    quantity: number;
    unit_price_cents: number;
  }>(
    'SELECT product_id, quantity, unit_price_cents FROM order_items WHERE order_id = $1 ORDER BY id',
    [id]
  );

  const items: OrderItem[] = itemsResult.rows.map(row => ({
    productId: row.product_id,
    quantity: row.quantity,
    unitPriceCents: row.unit_price_cents,
    lineTotalCents: row.unit_price_cents * row.quantity,
  }));

  const totalCents = items.reduce((sum, i) => sum + i.lineTotalCents, 0);

  return {
    id: orderRow.id,
    customerId: orderRow.customer_id,
    items,
    totalCents,
  };
}
