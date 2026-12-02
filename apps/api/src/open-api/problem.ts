// 统一错误格式（RFC 9457 application/problem+json）：{ type, title, status, detail }。只用于 /v1。
import { ArgumentsHost, Catch, HttpException, HttpStatus, Logger, type ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';

const TITLES: Record<number, string> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 429: 'Too Many Requests', 500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout' };

export class ApiProblem extends HttpException {
  constructor(status: number, readonly code: string, detail: string, readonly headers: Record<string, string> = {}) { super(detail, status); }
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly log = new Logger('v1');
  catch(e: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    let status = HttpStatus.INTERNAL_SERVER_ERROR, code = 'internal', detail = '服务内部错误，稍后再试';
    if (e instanceof ApiProblem) { status = e.getStatus(); code = e.code; detail = e.message; for (const [k, v] of Object.entries(e.headers)) res.setHeader(k, v); }
    else if (e instanceof HttpException) {
      status = e.getStatus();
      const r = e.getResponse() as string | { message?: string | string[] };
      detail = typeof r === 'string' ? r : Array.isArray(r.message) ? r.message.join('; ') : String(r.message ?? e.message);
      code = status === 404 ? 'not_found' : status === 400 ? 'invalid_request' : 'error';
    } else this.log.error((e as Error)?.stack ?? String(e));
    res.status(status).type('application/problem+json').json({ type: `/v1/docs#errors`, title: TITLES[status] ?? 'Error', status, code, detail });
  }
}
