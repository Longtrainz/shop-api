import { FastifyInstance } from 'fastify';
import { getAllProducts } from '../db/queries';

export async function productRoutes(app: FastifyInstance): Promise<void> {
  app.get('/products', async (_request, reply) => {
    const products = await getAllProducts();
    return reply.status(200).send(products);
  });
}
