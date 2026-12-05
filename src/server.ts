/**
 * Entry point: starts the HTTP server.
 */
import { buildApp } from './app';
import { pool } from './db/pool';

const PORT = parseInt(process.env.PORT ?? '3001', 10);
const HOST = process.env.HOST ?? '0.0.0.0';

const app = buildApp();

app.listen({ port: PORT, host: HOST }, (err) => {
  if (err) {
    app.log.error({ err }, 'Failed to start server');
    void pool.end();
    process.exit(1);
  }
});

// Graceful shutdown
function shutdown(signal: string): void {
  app.log.info({ signal }, 'Shutting down');
  app.close(() => {
    void pool.end().then(() => {
      process.exit(0);
    });
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
