/**
 * Application factory.
 * Creates and configures the Fastify instance.
 * Separating this from server.ts makes it easy to import the app in tests.
 */
import Fastify, { FastifyInstance } from 'fastify';
import { healthRoutes } from './routes/health';
import { productRoutes } from './routes/products';
import { orderRoutes } from './routes/orders';
import { metricsRoute } from './routes/metrics';
import { registerErrorHandler } from './plugins/errorHandler';
import { createMetrics } from './metrics/registry';
import { registerRequestMetricsHooks } from './hooks/requestMetrics';

export function buildApp(): FastifyInstance {
  const app = Fastify({
    // Fastify uses pino under the hood; structured JSON logs come for free.
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
    },
    // Make Fastify's Ajv instance reject (not strip) additional properties
    // so that additionalProperties:false in schemas returns 400, not silently drops.
    // coerceTypes:false ensures wrong JSON types (boolean, string, array where integer
    // is expected) are rejected rather than silently cast to the right type.
    ajv: {
      customOptions: {
        removeAdditional: false,
        allErrors: true,
        coerceTypes: false,
      },
    },
  });

  // Each buildApp() call gets its own isolated Registry so that calling
  // buildApp() twice (e.g. in tests) never throws "metric already registered"
  // and never mixes two instances' counts.
  const metrics = createMetrics();

  // Register lifecycle hooks before routes so every route is covered.
  registerRequestMetricsHooks(app, metrics);

  // Register error handler before routes so it covers all of them.
  registerErrorHandler(app);

  // Routes
  app.register(healthRoutes);
  app.register(productRoutes);
  app.register(orderRoutes);
  app.register(metricsRoute, metrics);

  return app;
}
