/**
 * Fastify lifecycle hooks that record per-request metrics.
 *
 * Recording strategy:
 * - onRequest: snapshot the start time using process.hrtime.bigint() (monotonic,
 *   nanosecond resolution, unaffected by wall-clock adjustments).
 * - onResponse: compute elapsed duration, resolve the route label, and record
 *   both the counter and the histogram exactly once after the response is sent.
 *
 * Exclusions: /metrics and /health are never counted, so scraping and
 * readiness probes don't skew the numbers.
 *
 * Route label: request.routeOptions.url is the template string Fastify stores
 * after route matching (e.g. "/orders/:id"). It is undefined for 404s that did
 * not match any registered route — those get the label value "unmatched".
 */
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { AppMetrics } from '../metrics/registry';

// Routes that must not appear in the two custom metrics.
const EXCLUDED_ROUTES = new Set(['/metrics', '/health']);

export function registerRequestMetricsHooks(
  app: FastifyInstance,
  metrics: AppMetrics
): void {
  const { httpRequestsTotal, httpRequestDurationSeconds } = metrics;

  // Attach a start timestamp to every request object.
  app.addHook('onRequest', (request: FastifyRequest, _reply: FastifyReply, done) => {
    (request as FastifyRequest & { _startNs: bigint })._startNs =
      process.hrtime.bigint();
    done();
  });

  // After the response is sent, record counter + histogram.
  app.addHook('onResponse', (request: FastifyRequest, reply: FastifyReply, done) => {
    const startNs = (request as FastifyRequest & { _startNs?: bigint })._startNs;

    // Resolve the route template; fall back to "unmatched" for 404s with no
    // matching route definition.
    const routeTemplate: string = request.routeOptions?.url ?? 'unmatched';

    // Skip /metrics and /health themselves.
    if (EXCLUDED_ROUTES.has(routeTemplate)) {
      done();
      return;
    }

    const method = request.method;
    const statusCode = String(reply.statusCode);
    const route = routeTemplate;

    // Duration: convert nanoseconds → seconds as a float.
    const durationSeconds =
      startNs !== undefined
        ? Number(process.hrtime.bigint() - startNs) / 1e9
        : 0;

    httpRequestsTotal.inc({ method, route, status_code: statusCode });
    httpRequestDurationSeconds.observe(
      { method, route, status_code: statusCode },
      durationSeconds
    );

    done();
  });
}
