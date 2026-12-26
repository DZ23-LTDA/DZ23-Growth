/**
 * F7-C2 (REQ-F7-030, 032 e 038; R-F7-60 e R-F7-63): quem chama a API v1.
 *
 * Token de aplicativo já chega conferido por `delegated-auth.ts`. Aqui entra a chave de API: ela vale pela pessoa que a criou, com o vínculo e o
 * perfil lidos AGORA, cortados pelas permissões da chave — a mesma leitura e o mesmo corte do token. Nada disso fica em memória.
 *
 *   chave existe, ativa e no prazo   401
 *   endereço de rede permitido       403
 *   limite da chave e da empresa     429
 *   permissão da rota                403
 *   quem criou ainda é da empresa    403, dizendo para criar outra
 *   conexão não pausada (F7-K2)      403 (a mesma chave volta a valer quando for retomada)
 *   empresa ativa                    403 (suspensa: a mesma chave volta a valer na reativação)
 *   ambiente                         403 (teste só em empresa de teste; produção nunca nela)
 *   perfil ∩ permissões e módulos    403
 *
 * Não conseguir ler é negar (503).
 */
import { DelegatedAuthError } from '../../oauth-server/delegated-principal.js';
import { requireDelegatedScope } from '../../plugins/delegated-auth.js';
import { PublicApiError } from './errors.js';
import { RATE_WINDOW_MS, addressWindow, callWindows } from './rate-limit.js';
import { callOf } from './request-log.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { DeveloperApiKeyRecord } from '../../developer/index.js';
import type { PublicApiErrorCode } from './errors.js';
import type { PublicApiLimits, RateDecision, SharedRateLimiter } from './rate-limit.js';
import type { CompanySandbox } from './sandbox.js';
import type { PublicApiRouteSpec } from './spec.js';

const API_KEY = /^Bearer\s+(dz23_(?:live|test)_\S{1,200})\s*$/iu;
/** A chave sem prazo ainda precisa de um prazo no contexto da chamada, que é lido de novo na próxima. */
const CALL_TTL_MS = 60_000;
const REMEMBERED_MAX = 5_000;

export interface PublicApiAuthenticationDependencies {
  app: FastifyInstance;
  limiter: SharedRateLimiter;
  limits: PublicApiLimits;
  sandbox: () => CompanySandbox;
  now: () => Date;
}

export class PublicApiAuthentication {
  /** Recusa ou uso já gravado neste minuto: a trilha não cresce uma linha por chamada. */
  private readonly recorded = new Map<string, number>();

  constructor(private readonly deps: PublicApiAuthenticationDependencies) {}

  async authenticate(request: FastifyRequest, reply: FastifyReply, spec: PublicApiRouteSpec): Promise<void> {
    if (request.delegated) {
      this.identify(request, `app:${request.delegated.grantId}`, request.delegated.membershipContext.tenantId, request.delegated.membershipContext.companyId!);
      await this.spend(request, reply, spec);
    } else {
      await this.apiKey(request, reply, spec);
    }
    // A escrita devolve o registro: precisa também poder ler.
    if (spec.readScope) await requireDelegatedScope(request, spec.readScope, 'view');
  }

  /** Erro de quem ainda não gastou janela: a credencial recusada gasta a do endereço; a que falhou no escopo, a dela. */
  async afterRefusal(request: FastifyRequest, reply: FastifyReply, statusCode: number, spec: PublicApiRouteSpec | undefined): Promise<PublicApiError | null> {
    const call = callOf(request);
    if (call.counted || statusCode >= 500) return null;
    if (request.delegated && spec) {
      this.identify(request, `app:${request.delegated.grantId}`, request.delegated.membershipContext.tenantId, request.delegated.membershipContext.companyId!);
      try {
        await this.spend(request, reply, spec);
        return null;
      } catch (error) {
        return error instanceof PublicApiError ? error : null;
      }
    }
    call.counted = true;
    const decision = await this.deps.limiter.consume([addressWindow('api-recusa', request.ip, this.deps.limits.failuresPerAddress)]);
    return decision.allowed ? null : limited(reply, decision);
  }

  private identify(request: FastifyRequest, credentialRef: string, tenantId: string, companyId: string): void {
    Object.assign(callOf(request), { credentialRef, tenantId, companyId });
  }

  private async spend(request: FastifyRequest, reply: FastifyReply, spec: PublicApiRouteSpec): Promise<void> {
    const call = callOf(request);
    call.counted = true;
    const decision = await this.deps.limiter.consume(callWindows({ companyId: call.companyId!, credential: call.credentialRef! }, this.deps.limits, spec.method !== 'GET'));
    if (decision.degraded) call.degraded = true;
    reply.headers({ 'RateLimit-Limit': String(decision.limit), 'RateLimit-Remaining': String(decision.remaining), 'RateLimit-Reset': String(decision.resetSeconds) });
    if (!decision.allowed) throw limited(reply, decision);
  }

  private async apiKey(request: FastifyRequest, reply: FastifyReply, spec: PublicApiRouteSpec): Promise<void> {
    const { app, sandbox } = this.deps;
    const token = API_KEY.exec(request.headers.authorization ?? '')?.[1];
    if (!token) throw new PublicApiError('PUBLIC_API_CREDENTIAL_REQUIRED');
    const now = this.deps.now();
    const record = await reading(() => app.developerApiKeys.identify(token));
    if (!record) return this.refuse(request, undefined, 'PUBLIC_API_KEY_INVALID', spec);
    this.identify(request, `chave:${record.id}`, record.tenantId, record.companyId);
    callOf(request).usageKind = record.usageKind;
    const own = app.developerApiKeys.refusalOf(record, request.ip, now);
    // Chave desligada não gasta a janela da empresa: senão uma chave vazada e já revogada pararia as outras.
    if (own) return this.refuse(request, record, ({ revogada: 'PUBLIC_API_KEY_REVOKED', vencida: 'PUBLIC_API_KEY_EXPIRED', endereco: 'PUBLIC_API_KEY_ADDRESS_DENIED' } as const)[own], spec);
    await this.spend(request, reply, spec);

    const permission = record.permissions.find((granted) => granted === spec.scope);
    if (!permission) return this.refuse(request, record, 'PUBLIC_API_PERMISSION_MISSING', spec);
    if (!record.createdBy) return this.refuse(request, record, 'PUBLIC_API_KEY_WITHOUT_OWNER', spec);
    const scope = { tenantId: record.tenantId, companyId: record.companyId };
    const expiresAt = record.expiresAt ?? new Date(now.getTime() + CALL_TTL_MS);
    const createdBy = record.createdBy;
    const [found, isTest] = await reading(() => Promise.all([
      app.oauthServer.principals.personNow({ ...scope, userId: createdBy, scopes: record.permissions, expiresAt, connectionId: record.id }), sandbox().isTest(scope),
    ]));
    if (!found.ok) {
      if (found.reason === 'empresa' && found.denial.reason !== 'pessoa_sem_acesso') return this.refuse(request, record, found.denial.ends ? 'PUBLIC_API_COMPANY_CLOSED' : 'PUBLIC_API_COMPANY_SUSPENDED', spec);
      return this.refuse(request, record, found.reason === 'pausada' ? 'OAUTH_CONNECTION_PAUSED' : 'PUBLIC_API_KEY_OWNER_LEFT', spec);
    }
    if (record.environment === 'sandbox' && !isTest) return this.refuse(request, record, 'PUBLIC_API_TEST_KEY_ON_REAL_COMPANY', spec);
    if (record.environment === 'production' && isTest) return this.refuse(request, record, 'PUBLIC_API_LIVE_KEY_ON_TEST_COMPANY', spec);

    const { person } = found;
    request.delegated = {
      tokenId: record.id, grantId: record.id, clientId: `api-key:${record.id}`, scopes: record.permissions, resource: app.oauthServer.endpoints.resources.api, expiresAt, ...person,
    };
    request.authKind = 'chave_api';
    request.authenticated = true;
    request.actor = person.actor;
    request.authContext = person.authContext;
    request.membershipContext = person.membershipContext;
    request.userContext = person.userContext;
    // Se alguém ler o perfil inteiro no lugar do recortado, a chave teria o acesso todo da pessoa: melhor não responder.
    if (await app.access.forRequest(request) !== person.access) throw new Error('DELEGATED_ACCESS_NOT_WIRED');
    await requireDelegatedScope(request, spec.scope, spec.action);
    if (this.firstThisMinute(`uso:${record.id}`)) {
      await reading(() => app.developerApiKeys.recordUse({ record, permission, sourceIp: request.ip, requestId: request.id, now }));
    }
  }

  /** Grava a recusa (uma por minuto, por chave e motivo) e a devolve. Falha na gravação não vira acesso: a recusa sai do mesmo jeito. */
  private async refuse(request: FastifyRequest, record: DeveloperApiKeyRecord | undefined, code: PublicApiErrorCode | 'OAUTH_CONNECTION_PAUSED', spec: PublicApiRouteSpec): Promise<never> {
    if (this.firstThisMinute(`${record?.id ?? `ip:${request.ip}`}:${code}`)) {
      const permission = record?.permissions.find((granted) => granted === spec.scope);
      await this.deps.app.developerApiKeys.recordRefusal({ record, code, permission, sourceIp: request.ip, requestId: request.id })
        .catch((error: unknown) => request.log.error({ event: 'public_api_refusal_not_recorded', err: error }, 'a recusa da chave de API não foi para a trilha'));
    }
    // O mesmo código e texto do token de aplicativo pausado.
    throw code === 'OAUTH_CONNECTION_PAUSED' ? new DelegatedAuthError(code) : new PublicApiError(code);
  }

  private firstThisMinute(name: string): boolean {
    const now = this.deps.now().getTime();
    if ((this.recorded.get(name) ?? 0) > now) return false;
    if (this.recorded.size >= REMEMBERED_MAX) this.recorded.clear();
    this.recorded.set(name, now + RATE_WINDOW_MS);
    return true;
  }
}

function limited(reply: FastifyReply, decision: RateDecision): PublicApiError {
  reply.headers({ 'RateLimit-Limit': String(decision.limit), 'RateLimit-Remaining': '0', 'RateLimit-Reset': String(decision.resetSeconds) });
  return new PublicApiError('PUBLIC_API_RATE_LIMITED', { retryAfterSeconds: decision.resetSeconds });
}

async function reading<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new PublicApiError('PUBLIC_API_TEMPORARILY_UNAVAILABLE', { retryAfterSeconds: 5, cause: error });
  }
}
