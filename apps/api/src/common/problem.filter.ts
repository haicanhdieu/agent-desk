import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ZodValidationException } from 'nestjs-zod';
import { z } from 'zod';
import {
  PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE,
  PROVIDER_UNAVAILABLE_PROBLEM_TYPE,
  type ProblemSchema,
} from '@agentdesk/contracts';
import { ProviderReauthRequiredError, ProviderUnavailableError } from '@agentdesk/core';
import { describeError } from './pg-errors';
import { requestContext } from './request-context';
import {
  ConflictProblemException,
  NotFoundProblemException,
  UnprocessableProblemException,
  type ValidationIssue,
  ValidationProblemException,
  toIssues,
} from './zod-validation';
import type { Logger } from 'pino';

/** The problem `type` an exception carries (OrgMismatchException, OrgSuspendedException), else undefined. */
function problemTypeOf(e: unknown): string | undefined {
  if (!(e instanceof HttpException) || !('problemType' in e)) return undefined;
  return typeof e.problemType === 'string' ? e.problemType : undefined;
}

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

const TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

const CLIENT_ERROR_DETAIL: Record<number, string> = {
  400: 'Malformed request',
  413: 'Request body too large',
  415: 'Unsupported media type',
};

function clientErrorStatus(e: unknown): number | undefined {
  if (typeof e !== 'object' || e === null || !('statusCode' in e)) return undefined;
  const code = e.statusCode;
  return typeof code === 'number' && Number.isInteger(code) && code >= 400 && code <= 499 ? code : undefined;
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    const requestId = requestContext.get()?.requestId ?? host.switchToHttp().getRequest<FastifyRequest>().id;
    let status: number = HttpStatus.INTERNAL_SERVER_ERROR;
    let detail: string | undefined;
    let errors: ValidationIssue[] | undefined;
    let type: string | undefined;

    if (exception instanceof ValidationProblemException) {
      status = 400;
      detail = 'Request validation failed';
      errors = exception.issues;
    } else if (exception instanceof ZodValidationException) {
      status = 400;
      detail = 'Request validation failed';
      const zerr = exception.getZodError();
      errors = zerr instanceof z.ZodError ? toIssues(zerr) : [];
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      // Nest rewraps Fastify-native errors (bad JSON, 413, 415) as a bare `HttpException(message, status)`. Domain code
      // throws subclasses (NotFoundException, ...), so a bare 4xx HttpException is Fastify-origin: use fixed text.
      const fastifyOrigin = exception.constructor === HttpException && status >= 400 && status < 500;
      detail = fastifyOrigin
        ? (CLIENT_ERROR_DETAIL[status] ?? 'The request could not be processed')
        : typeof body === 'string'
          ? body
          : exception.message;
      if (
        exception instanceof ConflictProblemException ||
        exception instanceof NotFoundProblemException ||
        exception instanceof UnprocessableProblemException
      ) {
        errors = exception.issues;
      }
    } else if (exception instanceof ProviderReauthRequiredError) {
      // The user's token at the provider is dead: not 401 (that reads as an expired Agent Desk session).
      status = 409;
      type = PROVIDER_REAUTH_REQUIRED_PROBLEM_TYPE;
      detail = 'Your account at the provider must be connected again.';
      this.logger.warn({ err: exception.name }, 'provider token needs reauthorization');
    } else if (exception instanceof ProviderUnavailableError) {
      status = exception.rateLimited ? 429 : 503;
      type = PROVIDER_UNAVAILABLE_PROBLEM_TYPE;
      detail = exception.rateLimited
        ? 'The provider is limiting requests. Try again later.'
        : 'The provider is not available right now. Try again later.';
      // Name and upstream status only: never the provider's message, headers or any token.
      this.logger.warn({ err: exception.name, upstreamStatus: exception.upstreamStatus }, 'provider request failed');
    } else if (clientErrorStatus(exception) !== undefined) {
      // Fastify-native 4xx (malformed JSON, 413, 415, ...): fixed text per status, never the raw message.
      status = clientErrorStatus(exception) ?? 400;
      detail = CLIENT_ERROR_DETAIL[status] ?? 'The request could not be processed';
    } else {
      // Unexpected: never leak internals to the client, and log only the name and pg code (a drizzle message carries
      // the query params, e.g. a setup script body).
      this.logger.error({ err: describeError(exception) }, 'unhandled exception');
    }

    const problem: ProblemSchema = {
      type: type ?? problemTypeOf(exception) ?? 'about:blank',
      title: TITLES[status] ?? HttpStatus[status] ?? 'Error',
      status,
      ...(detail !== undefined && status !== 500 ? { detail } : {}),
      ...(requestId ? { requestId } : {}),
      ...(errors ? { errors } : {}),
      ...(exception instanceof HttpException &&
      'runsInProgress' in exception &&
      typeof exception.runsInProgress === 'number'
        ? { runsInProgress: exception.runsInProgress }
        : {}),
    };
    void reply.status(status).header('content-type', PROBLEM_CONTENT_TYPE).send(problem);
  }
}
