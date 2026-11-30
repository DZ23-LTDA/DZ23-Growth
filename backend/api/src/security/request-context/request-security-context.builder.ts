import { RequestSecurityContextError } from './request-security-context.errors.js';

import type { FastifyRequest } from 'fastify';
import type {
  AuditRequestContext,
  RequestClientContext,
  RequestSecurityContext,
} from './request-security-context.types.js';

const sensitiveHeaderFragments = [
  'authorization',
  'cookie',
  'set-cookie',
  'api-key',
  'x-api-key',
  'token',
  'password',
];

const maxUserAgentLength = 240;

export function buildRequestSecurityContext(request: FastifyRequest): RequestSecurityContext {
  validateActorConsistency(request);

  const membershipContext = request.membershipContext;
  const tenantId = membershipContext?.tenantId ?? request.authContext?.tenantId ?? request.actor?.tenantId;
  const allowedCompanyIds = membershipContext?.allowedCompanyIds
    ?? request.authContext?.companyIds
    ?? request.actor?.companyIds
    ?? [];
  const companyId = membershipContext?.companyId ?? request.actor?.companyId;

  if (companyId && !allowedCompanyIds.includes(companyId)) {
    throw new RequestSecurityContextError(
      'REQUEST_CONTEXT_COMPANY_FORBIDDEN',
      'Request companyId is not allowed for actor.',
    );
  }

  const ip = sanitizeIp(request.ip);
  const userAgent = sanitizeUserAgent(request.headers['user-agent']);

  return {
    requestId: request.id,
    actor: {
      authenticated: request.authenticated,
      ...(request.actor?.id ? { actorId: request.actor.id } : {}),
      ...(request.actor?.role ? { actorRole: request.actor.role } : {}),
      ...(request.userContext
        ? {
            user: {
              userId: request.userContext.userId,
              email: request.userContext.email,
              status: request.userContext.status,
            },
          }
        : {}),
    },
    tenant: {
      ...(tenantId ? { tenantId } : {}),
      ...(companyId ? { companyId } : {}),
      allowedCompanyIds,
    },
    client: {
      ...(ip ? { ip } : {}),
      ...(userAgent ? { userAgent } : {}),
      headers: sanitizeHeaders(request.headers),
    },
    routeMethod: request.method,
    routePath: routePathFromRequest(request),
  };
}

export function toAuditContext(context: RequestSecurityContext): AuditRequestContext {
  return {
    requestId: context.requestId,
    authenticated: context.actor.authenticated,
    ...(context.actor.actorId ? { actorId: context.actor.actorId } : {}),
    ...(context.actor.actorRole ? { actorRole: context.actor.actorRole } : {}),
    ...(context.tenant.tenantId ? { tenantId: context.tenant.tenantId } : {}),
    ...(context.tenant.companyId ? { companyId: context.tenant.companyId } : {}),
    ...(context.client.ip ? { ip: context.client.ip } : {}),
    ...(context.client.userAgent ? { userAgent: context.client.userAgent } : {}),
    routeMethod: context.routeMethod,
    routePath: context.routePath,
  };
}

export function sanitizeHeaders(headers: FastifyRequest['headers']): RequestClientContext['headers'] {
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [
      key.toLowerCase(),
      isSensitiveHeader(key) ? '[redacted]' : sanitizeHeaderValue(value),
    ]),
  );
}

export function sanitizeUserAgent(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const normalized = value.replace(/[\r\n\t]/gu, ' ').trim();
  if (!normalized) {
    return undefined;
  }

  return normalized.slice(0, maxUserAgentLength);
}

export function sanitizeIp(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }

  const trimmed = value.trim();
  const withoutIpv6Prefix = trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;

  if (isValidIpv4(withoutIpv6Prefix) || isLikelyIpv6(withoutIpv6Prefix)) {
    return withoutIpv6Prefix;
  }

  throw new RequestSecurityContextError(
    'REQUEST_CONTEXT_IP_INVALID',
    'Request IP address is invalid.',
  );
}

function validateActorConsistency(request: FastifyRequest): void {
  if (!request.authenticated) {
    return;
  }

  if (!request.actor || !request.authContext) {
    throw new RequestSecurityContextError(
      'REQUEST_CONTEXT_ACTOR_INCONSISTENT',
      'Authenticated request requires actor and authContext.',
    );
  }

  if (
    request.actor.id !== request.authContext.actorId
    || request.actor.role !== request.authContext.role
    || request.actor.tenantId !== request.authContext.tenantId
  ) {
    throw new RequestSecurityContextError(
      'REQUEST_CONTEXT_ACTOR_INCONSISTENT',
      'Request actor is inconsistent with authContext.',
    );
  }

  if (request.membershipContext) {
    if (
      request.membershipContext.actorId !== request.actor.id
      || request.membershipContext.tenantId !== request.authContext.tenantId
      || request.membershipContext.tenantId !== request.actor.tenantId
    ) {
      throw new RequestSecurityContextError(
        'REQUEST_CONTEXT_ACTOR_INCONSISTENT',
        'Request membershipContext is inconsistent with actor.',
      );
    }

    if (request.actor.companyId && !request.membershipContext.allowedCompanyIds.includes(request.actor.companyId)) {
      throw new RequestSecurityContextError(
        'REQUEST_CONTEXT_COMPANY_FORBIDDEN',
        'Request actor companyId is not allowed by membership.',
      );
    }
  }
}

function routePathFromRequest(request: FastifyRequest): string {
  const routePath = request.routeOptions.url;

  if (typeof routePath === 'string' && routePath.length > 0) {
    return routePath;
  }

  return request.url.split('?')[0] ?? request.url;
}

function isSensitiveHeader(key: string): boolean {
  const normalized = key.toLowerCase();

  return sensitiveHeaderFragments.some((fragment) => normalized.includes(fragment));
}

function sanitizeHeaderValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value.join(',').slice(0, 240);
  }

  return typeof value === 'string' ? value.slice(0, 240) : '';
}

function isValidIpv4(value: string): boolean {
  const parts = value.split('.');

  return parts.length === 4 && parts.every((part) => {
    if (!/^\d{1,3}$/u.test(part)) {
      return false;
    }

    const number = Number(part);
    return number >= 0 && number <= 255;
  });
}

function isLikelyIpv6(value: string): boolean {
  return /^[0-9a-f:]+$/iu.test(value) && value.includes(':') && value.length <= 45;
}
