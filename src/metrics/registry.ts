/**
 * Per-app metrics registry.
 *
 * createMetrics() is called once per buildApp() call, so each app instance
 * gets its own isolated Registry. This prevents "metric already registered"
 * errors when buildApp() is called more than once (e.g. in tests) and
 * prevents the two instances' counters from mixing together.
 *
 * We deliberately do NOT use prom-client's global defaultRegistry so there
 * is no shared mutable state between app instances.
 */
import { Registry, Counter, Histogram } from 'prom-client';

export interface AppMetrics {
  registry: Registry;
  httpRequestsTotal: Counter<'method' | 'route' | 'status_code'>;
  httpRequestDurationSeconds: Histogram<'method' | 'route' | 'status_code'>;
}

export function createMetrics(): AppMetrics {
  const registry = new Registry();

  const httpRequestsTotal = new Counter<'method' | 'route' | 'status_code'>({
    name: 'shop_api_http_requests_total',
    help: 'Total number of completed HTTP requests',
    labelNames: ['method', 'route', 'status_code'],
    registers: [registry],
  });

  const httpRequestDurationSeconds = new Histogram<'method' | 'route' | 'status_code'>({
    name: 'shop_api_http_request_duration_seconds',
    help: 'HTTP request duration in seconds',
    labelNames: ['method', 'route', 'status_code'],
    // Buckets chosen for a local API: 1 ms up to 10 s
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });

  return { registry, httpRequestsTotal, httpRequestDurationSeconds };
}
