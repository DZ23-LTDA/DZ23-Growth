import compress from '@fastify/compress';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';

import { JoseJwtAuthAdapter, createJwtAuthConfig, matchedRoutePath } from '../security/index.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ConfigService } from '../config/config.service.js';

function normalizeCorsOrigin(value: string): string | undefined {
  const candidate = value.trim();
  if (!candidate || candidate === '*' || candidate.includes('*')) return undefined;

  try {
    const url = new URL(candidate);
    const isHttpOrigin = url.protocol === 'http:' || url.protocol === 'https:';
    const hasNoPath = url.pathname === '' || url.pathname === '/';
    const hasNoCredentials = !url.username && !url.password;
    if (!isHttpOrigin || !hasNoPath || url.search || url.hash || !hasNoCredentials) return undefined;

    return url.origin;
  } catch {
    return undefined;
  }
}

function parseOriginList(value: string): string[] {
  return value
    .split(',')
    .map(normalizeCorsOrigin)
    .filter((origin): origin is string => Boolean(origin));
}

function buildDz23CanonicalOrigins(appPublicUrl: string): string[] {
  try {
    const url = new URL(appPublicUrl);
    if (!url.hostname.endsWith('dz23.com.br')) return [];
    return [`${url.protocol}//app.dz23.com.br`, `${url.protocol}//www.dz23.com.br`, `${url.protocol}//dz23.com.br`];
  } catch {
    return [];
  }
}

function resolveCorsOrigin(config: ConfigService): string | string[] {
  const env = config.env;
  const origins = [
    ...parseOriginList(env.CORS_ORIGIN),
    ...parseOriginList(env.APP_PUBLIC_URL),
    ...env.BILLING_RETURN_URL_ORIGINS.flatMap(parseOriginList),
    ...buildDz23CanonicalOrigins(env.APP_PUBLIC_URL),
  ];
  const uniqueOrigins = Array.from(new Set(origins));
  return uniqueOrigins.length > 1 ? uniqueOrigins : uniqueOrigins[0] ?? [];
}

function isCorsOriginAllowed(origin: string, allowedOrigins: string | string[]): boolean {
  if (typeof allowedOrigins === 'string') return origin === allowedOrigins;
  return allowedOrigins.includes(origin);
}

function applyCorsHeaders(origin: string | undefined, allowedOrigins: string | string[], reply: FastifyReply): void {
  if (!origin || !isCorsOriginAllowed(origin, allowedOrigins)) return;

  reply.header('Access-Control-Allow-Origin', origin);
  reply.header('Access-Control-Allow-Credentials', 'true');
  reply.header('Access-Control-Allow-Methods', 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS');
  reply.header(
    'Access-Control-Allow-Headers',
    'content-type, authorization, x-tenant-id, x-request-id, idempotency-key',
  );
  reply.header('Vary', 'Origin');
}

function allowCorsPreflightWithoutRateLimit(request: FastifyRequest): boolean {
  return request.method === 'OPTIONS';
}

/**
 * FIX-O15 (2a): o texto padrão do @fastify/rate-limit é inglês ("Rate limit exceeded, retry in 1 second") e a
 * tela o mostrava como veio. Mesmo formato do padrão (um Error com `statusCode`, então o status 429 e o código
 * `RATE_LIMIT_EXCEEDED` do normalizador não mudam; o `Retry-After` é posto pelo plugin), só a mensagem é nossa.
 */
export function rateLimitError(statusCode: number, ttlMs: number): Error & { statusCode: number } {
  const seconds = Math.max(1, Math.ceil(ttlMs / 1000));
  const error = new Error(
    `Muitos pedidos em pouco tempo. Aguarde ${seconds} ${seconds === 1 ? 'segundo' : 'segundos'} e tente de novo.`,
  ) as Error & { statusCode: number };
  error.statusCode = statusCode;
  return error;
}

export async function registerSecurityPlugins(app: FastifyInstance, config: ConfigService): Promise<void> {
  const env = config.env;
  const corsOrigin = resolveCorsOrigin(config);
  const rateLimitJwt = new JoseJwtAuthAdapter(createJwtAuthConfig(config));

  await app.register(helmet, {
    hidePoweredBy: true,
    global: true,
  });
  await app.register(cors, {
    origin: corsOrigin,
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });
  app.addHook('onRequest', async (request, reply) => {
    applyCorsHeaders(request.headers.origin, corsOrigin, reply);
  });
  await app.register(rateLimit, {
    max: (_request, key) => (key.startsWith(SESSION_KEY) ? Math.max(env.RATE_LIMIT_MAX, env.RATE_LIMIT_SESSION_MAX) : env.RATE_LIMIT_MAX),
    timeWindow: env.RATE_LIMIT_WINDOW,
    allowList: allowCorsPreflightWithoutRateLimit,
    keyGenerator: async (request) => rateLimitKey(request, rateLimitJwt),
    errorResponseBuilder: (_request, context) => rateLimitError(context.statusCode, context.ttl),
  });
  await app.register(compress);
  await app.register(jwt, {
    secret: env.JWT_SECRET,
  });

  app.addHook('onSend', async (request, reply) => {
    reply.removeHeader('x-powered-by');
    reply.header(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
    );
    if (isApiRequest(request)) {
      reply.header('Cache-Control', 'no-store');
    }
  });
}

/**
 * F1-FIX8 item 1: `/%61pi/...` casa a rota `/api/...` e saía sem `no-store`. Decide pela rota que
 * casou; sem rota (404), pelo caminho decodificado.
 */
function isApiRequest(request: FastifyRequest): boolean {
  const routePath = matchedRoutePath(request);
  if (routePath) return routePath.startsWith('/api/');
  const raw = request.url.split('?', 1)[0] ?? request.url;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // Codificação inválida: fica com o texto cru e, por segurança, trata como API.
    return true;
  }
  return raw.startsWith('/api/') || decoded.replace(/^\/+/u, '/').startsWith('/api/');
}

/**
 * FECHO-W7: prefixo da sessão que o gancho de autenticação já conferiu (ele roda antes do limite). Só ela tem o teto maior
 * (`RATE_LIMIT_SESSION_MAX`), porque a loja divide UMA sessão entre várias abas e o caixa. Token válido numa rota pública conta à
 * parte, no teto comum; login, webhooks e as outras rotas com teto próprio não mudam.
 */
const SESSION_KEY = 'session:';

async function rateLimitKey(request: FastifyRequest, jwtAdapter: JoseJwtAuthAdapter): Promise<string> {
  const ipKey = `ip:${request.ip}`;
  // Entrada, cadastro e recuperação contam sempre pelo endereço: um token no pedido não abre outra contagem.
  if (!request.authenticated && matchedRoutePath(request)?.startsWith('/api/auth/')) return ipKey;
  const authorization = request.headers.authorization;
  if (!authorization) return ipKey;
  const match = /^Bearer\s+([^\s]+)$/iu.exec(authorization.trim());
  if (!match?.[1]) return ipKey;
  const validation = await jwtAdapter.validateToken(match[1]);
  if (!validation.valid || !validation.authClaims) return ipKey;
  if (validation.authClaims.sessionId) return `${request.authenticated ? SESSION_KEY : 'public-session:'}${validation.authClaims.sessionId}`;
  return `actor:${validation.authClaims.userId}`;
}
