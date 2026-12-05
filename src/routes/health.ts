import { FastifyInstance } from 'fastify';
import { checkDbReachable } from '../db/queries';

export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/health', async (_request, reply) => {
    const ok = await checkDbReachable();
    if (ok) {
      return reply.status(200).send({ status: 'ok' });
    }
    return reply.status(503).send({ error: { code: 'DB_UNREACHABLE', message: 'Database is unreachable' } });
  });
}
