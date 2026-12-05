-- Seed data for the Shop API learning project.
-- Uses INSERT ... ON CONFLICT DO NOTHING so it is safe to re-run.

INSERT INTO customers (id, name) VALUES (1, 'Test Customer')
  ON CONFLICT (id) DO NOTHING;

INSERT INTO products (id, name, price_cents) VALUES
  (1, 'Backpack',  2999),
  (2, 'Bike Light',  999)
  ON CONFLICT (id) DO NOTHING;

-- Keep sequences in sync after explicit id inserts.
SELECT setval('customers_id_seq', (SELECT MAX(id) FROM customers));
SELECT setval('products_id_seq',  (SELECT MAX(id) FROM products));
