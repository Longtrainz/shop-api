import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseError, Pool, QueryResult } from 'pg';
import { pool } from '../src/db/pool';
import { createOrder } from '../src/db/queries';

type SqlEvent = {
  sql: string;
  values: unknown[];
  result?: QueryResult;
  error?: unknown;
};

test('createOrder rolls back the order and first item after the second item violates CHECK', async () => {
  // This process owns the application pool; no server or other tests share it.
  const database = `shop_rollback_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ max: 1, connectionTimeoutMillis: 3000, query_timeout: 5000 });
  pool.options.database = database;
  pool.options.max = 1;
  pool.options.connectionTimeoutMillis = 3000;
  pool.options.query_timeout = 5000;
  const events: SqlEvent[] = [];

  let databaseCreated = false;
  let restoreQuery = (): void => {};
  try {
    // The identifier is generated locally from a fixed prefix and hexadecimal UUID.
    await admin.query(`CREATE DATABASE "${database}"`);
    databaseCreated = true;
    await pool.query(await readFile(join(__dirname, '../sql/schema.sql'), 'utf8'));
    const customers = await pool.query<{ id: number }>(
      'INSERT INTO customers (name) VALUES ($1), ($2) RETURNING id',
      ['rollback subject', 'unrelated control'],
    );
    const products = await pool.query<{ id: number }>(
      'INSERT INTO products (name, price_cents) VALUES ($1, $2), ($3, $4) RETURNING id',
      ['first test product', 100, 'second test product', 200],
    );
    const customerId = customers.rows[0].id;
    const controlCustomerId = customers.rows[1].id;
    const firstProductId = products.rows[0].id;
    const secondProductId = products.rows[1].id;
    const control = await createOrder(controlCustomerId, [{ productId: firstProductId, quantity: 2 }]);
    const controlSql = `SELECT o.*, i.id AS item_id, i.product_id, i.quantity, i.unit_price_cents
      FROM orders o JOIN order_items i ON i.order_id = o.id WHERE o.id = $1 ORDER BY i.id`;
    const controlBefore = await pool.query(controlSql, [control.id]);
    const before = await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const client = await pool.connect();
    const originalMethod = client.query;
    const originalQuery = originalMethod.bind(client);
    // Observe real SQL results, never replace execution with canned responses.
    client.query = (async (sql: string, values: unknown[] = []) => {
      const event: SqlEvent = { sql: sql.trim(), values };
      events.push(event);
      try {
        const result = await originalQuery(sql, values);
        event.result = result;
        return result;
      } catch (error) {
        event.error = error;
        throw error;
      }
    }) as typeof client.query;
    restoreQuery = () => {
      client.query = originalMethod;
    };
    client.release();

    await assert.rejects(
      createOrder(customerId, [
        { productId: firstProductId, quantity: 1 },
        { productId: secondProductId, quantity: 0 },
      ]),
      (error: unknown) => {
        assert.ok(error instanceof DatabaseError);
        assert.equal(error.code, '23514');
        assert.equal(error.table, 'order_items');
        assert.equal(error.constraint, 'order_items_quantity_check');
        return true;
      },
    );

    restoreQuery();
    const writes = events.filter(event => event.sql.startsWith('INSERT INTO'));
    assert.equal(writes.length, 3);
    const [orderWrite, firstItemWrite, secondItemWrite] = writes;
    assert.ok(orderWrite.sql.startsWith('INSERT INTO orders '));
    assert.equal(orderWrite.result?.rowCount, 1, 'Order INSERT must succeed');
    const orderId: number = orderWrite.result?.rows[0].id;
    assert.ok(Number.isInteger(orderId));
    assert.ok(firstItemWrite.sql.startsWith('INSERT INTO order_items '));
    assert.deepEqual(firstItemWrite.values, [orderId, firstProductId, 1, 100]);
    assert.equal(firstItemWrite.result?.rowCount, 1, 'First item INSERT must succeed');
    assert.ok(secondItemWrite.sql.startsWith('INSERT INTO order_items '));
    assert.deepEqual(secondItemWrite.values, [orderId, secondProductId, 0, 200]);
    assert.ok(secondItemWrite.error instanceof DatabaseError);
    assert.equal(secondItemWrite.error.code, '23514');

    // Acquire after createOrder released it. max: 1 prevents another connection
    // from hiding an aborted transaction. No repair SQL is allowed before these checks.
    const returned = await pool.connect();
    try {
      const after = await returned.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      assert.equal(after.rows[0].pid, before.rows[0].pid);
      assert.deepEqual((await returned.query('SELECT id FROM orders WHERE id = $1', [orderId])).rows, []);
      assert.deepEqual((await returned.query('SELECT id FROM order_items WHERE order_id = $1', [orderId])).rows, []);
      assert.deepEqual((await returned.query('SELECT id FROM orders WHERE customer_id = $1', [customerId])).rows, []);
      assert.deepEqual((await returned.query(controlSql, [control.id])).rows, controlBefore.rows);
    } finally {
      returned.release();
    }

    const next = await createOrder(customerId, [{ productId: secondProductId, quantity: 3 }]);
    assert.equal(next.totalCents, 600);
    assert.deepEqual((await pool.query('SELECT customer_id FROM orders WHERE id = $1', [next.id])).rows,
      [{ customer_id: customerId }]);
    assert.deepEqual((await pool.query(
      'SELECT product_id, quantity FROM order_items WHERE order_id = $1', [next.id],
    )).rows, [{ product_id: secondProductId, quantity: 3 }]);
    assert.equal((await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid, before.rows[0].pid);
  } finally {
    restoreQuery();
    try {
      // Repair only after assertions, including when the mutation leaves it aborted.
      if (pool.totalCount > 0) await pool.query('ROLLBACK');
    } finally {
      try {
        await pool.end();
      } finally {
        try {
          // All objects in this newly created database belong to this test.
          // No FORCE: never terminate another session to make cleanup succeed.
          if (databaseCreated) await admin.query(`DROP DATABASE "${database}"`);
        } finally {
          await admin.end();
        }
      }
    }
  }
});
