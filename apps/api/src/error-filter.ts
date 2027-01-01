import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import { logJson, requestPath, type HttpRequest, type HttpResponse } from './hardening';

/**
 * Phase 8: single exception filter. Every error leaves as the established
 * envelope { error: { code, message } } — never a stack trace, SQL detail,
 * or internal message in production. Full detail (including stack) is
 * logged internally as structured JSON with the request id.
 */

const STATUS_CODES: Record<number, string> = {
  400: 'validation', 401: 'unauthorized', 402: 'payment_required',
  403: 'forbidden', 404: 'not_found', 409: 'conflict', 413: 'payload_too_large',
  415: 'unsupported_media_type', 422: 'unprocessable', 429: 'rate_limited',
  500: 'internal_error', 502: 'bad_gateway', 503: 'service_unavailable',
};

interface Envelope { error: { code: string; message: string } }

function isEnvelope(v: unknown): v is Envelope {
  if (!v || typeof v !== 'object') return false;
  const err = (v as { error?: unknown }).error;
  return Boolean(err && typeof err === 'object' &&
    typeof (err as { code?: unknown }).code === 'string' &&
    typeof (err as { message?: unknown }).message === 'string');
}

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<HttpRequest>();
    const res = ctx.getResponse<HttpResponse>();
    const isProduction = process.env.NODE_ENV === 'production';

    let status = 500;
    let code = 'internal_error';
    let message = 'internal server error';

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body: unknown = exception.getResponse();
      if (isEnvelope(body)) {
        code = body.error.code;
        message = body.error.message;
      } else {
        code = STATUS_CODES[status] ?? 'error';
        // Nest's default 404 ("Cannot GET /...") and similar framework
        // messages are normalized so route shapes are not disclosed.
        message = status === 404 ? 'route not found'
          : status >= 500 && isProduction ? 'internal server error'
          : typeof body === 'string' ? body
          : exception.message;
      }
      if (status >= 500 && isProduction && code === 'internal_error') {
        message = 'internal server error';
      }
    } else if (!isProduction && exception instanceof Error) {
      // Development only: surface the message (still never the stack).
      message = exception.message;
    }

    if (status >= 500 || !(exception instanceof HttpException)) {
      logJson('error', {
        msg: 'request_error',
        requestId: req.requestId ?? null,
        method: req.method,
        path: requestPath(req),
        status,
        code,
        // Internal log only; the response above never carries this.
        error: exception instanceof Error ? exception.message : String(exception),
        stack: exception instanceof Error ? exception.stack : undefined,
      });
    }

    if (res.headersSent) return;
    res.devpilotErrorCode = code;
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (req.requestId) res.setHeader('X-Request-Id', req.requestId);
    res.end(JSON.stringify({ error: { code, message } } satisfies Envelope));
  }
}
