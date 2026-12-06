/**
 * Global Fastify error handler.
 * Translates known error codes into HTTP responses and ensures we never
 * leak SQL text, stack traces, or credentials to the client.
 */
import { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

interface AppError extends Error {
  code?: string;
  statusCode?: number;
  validation?: unknown[];
}

export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler(function (
    error: FastifyError & AppError,
    request: FastifyRequest,
    reply: FastifyReply
  ) {
    // Fastify schema validation failures
    if (error.validation != null) {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: error.message },
      });
    }

    // Malformed JSON body (Fastify's own JSON parser failure).
    // Fastify emits this as a 400 with code FST_ERR_CTP_INVALID_JSON_BODY.
    // The generic statusCode branch below would emit REQUEST_ERROR, but the
    // contract requires VALIDATION_ERROR for all invalid-request cases.
    if (error.code === 'FST_ERR_CTP_INVALID_JSON_BODY') {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'Request body is not valid JSON' },
      });
    }

    // Application-level NOT_FOUND
    if (error.code === 'NOT_FOUND') {
      return reply.status(404).send({
        error: { code: 'NOT_FOUND', message: error.message },
      });
    }

    // Application-level VALIDATION_ERROR
    if (error.code === 'VALIDATION_ERROR') {
      return reply.status(400).send({
        error: { code: 'VALIDATION_ERROR', message: error.message },
      });
    }

    // Explicit HTTP errors set by routes (e.g. reply.status(400))
    if (error.statusCode != null && error.statusCode < 500) {
      return reply.status(error.statusCode).send({
        error: { code: 'REQUEST_ERROR', message: error.message },
      });
    }

    // Anything else is an internal server error — log it but don't expose it
    request.log.error({ err: error }, 'Unhandled error');
    return reply.status(500).send({
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
  });
}
