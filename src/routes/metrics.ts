/**
 * GET /metrics — Prometheus exposition format.
 *
 * Serves the registry's current metric values. Does not touch the database,
 * so this endpoint stays up even if PostgreSQL is unreachable.
 */
import { FastifyInstance } from 'fastify';
import { AppMetrics } from '../metrics/registry';

export async function metricsRoute(
  app: FastifyInstance,
  metrics: AppMetrics
): Promise<void> {
  app.get('/metrics', async (_request, reply) => {
    const body = await metrics.registry.metrics();
    return reply
      .status(200)
      .header('Content-Type', metrics.registry.contentType)
      .send(body);
  });
}
