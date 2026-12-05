import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createOrder, getOrderById } from '../db/queries';

// ---------------------------------------------------------------------------
// Request body schema (Fastify uses JSON Schema for validation)
// ---------------------------------------------------------------------------

const orderItemSchema = {
  type: 'object',
  required: ['productId', 'quantity'],
  additionalProperties: false,
  properties: {
    productId: { type: 'integer', minimum: 1 },
    quantity: { type: 'integer', minimum: 1, maximum: 99 },
  },
} as const;

const createOrderBodySchema = {
  type: 'object',
  required: ['customerId', 'items'],
  additionalProperties: false,
  properties: {
    customerId: { type: 'integer', minimum: 1 },
    items: {
      type: 'array',
      minItems: 1,
      items: orderItemSchema,
    },
  },
} as const;

// ---------------------------------------------------------------------------
// Route handler types
// ---------------------------------------------------------------------------

interface CreateOrderBody {
  customerId: number;
  items: Array<{ productId: number; quantity: number }>;
}

interface GetOrderParams {
  id: string;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export async function orderRoutes(app: FastifyInstance): Promise<void> {
  // POST /orders
  app.post(
    '/orders',
    { schema: { body: createOrderBodySchema } },
    async (request: FastifyRequest<{ Body: CreateOrderBody }>, reply: FastifyReply) => {
      const { customerId, items } = request.body;

      // Check for duplicate productIds
      const productIds = items.map(i => i.productId);
      const uniqueIds = new Set(productIds);
      if (uniqueIds.size !== productIds.length) {
        const err: NodeJS.ErrnoException = new Error(
          'Duplicate productId in items — each product must appear at most once per order'
        );
        err.code = 'VALIDATION_ERROR';
        throw err;
      }

      const order = await createOrder(customerId, items);
      return reply.status(201).send(order);
    }
  );

  // GET /orders/:id
  app.get(
    '/orders/:id',
    async (request: FastifyRequest<{ Params: GetOrderParams }>, reply: FastifyReply) => {
      const rawId = request.params.id;

      // Validate that :id is a positive integer within PostgreSQL INTEGER range.
      // Values above 2147483647 cannot exist in the orders table (SERIAL/INTEGER column),
      // so they are treated as not found rather than forwarded to the DB where they
      // would cause a range error and surface as a 500.
      const PG_INT_MAX = 2_147_483_647;
      const numericId = parseInt(rawId, 10);
      if (isNaN(numericId) || String(numericId) !== rawId || numericId < 1) {
        const err: NodeJS.ErrnoException = new Error(
          `Order id must be a positive integer, got: ${rawId}`
        );
        err.code = 'VALIDATION_ERROR';
        throw err;
      }
      if (numericId > PG_INT_MAX) {
        const err: NodeJS.ErrnoException = new Error(`Order ${rawId} not found`);
        err.code = 'NOT_FOUND';
        throw err;
      }

      const order = await getOrderById(numericId);
      if (order === null) {
        const err: NodeJS.ErrnoException = new Error(`Order ${numericId} not found`);
        err.code = 'NOT_FOUND';
        throw err;
      }

      return reply.status(200).send(order);
    }
  );
}
