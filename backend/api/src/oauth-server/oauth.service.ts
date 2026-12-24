/**
 * F7-A5 (REQ-F7-031, REQ-F7-032; ADR-0011; plano da F7, decisões 8 a 10): núcleo do servidor OAuth 2.1.
 *
 * Só o fluxo de código com PKCE S256. Código e tokens são opacos (256 bits aleatórios); o banco guarda só o SHA-256.
 *
 * - O código vale 60 s e uma troca. Reapresentar o mesmo código com um pedido VÁLIDO derruba a família (OAuth 2.1 §4.1.3);
 *   com PKCE, aplicativo ou retorno errado só é recusado, sem derrubar nada — senão qualquer um que visse o código
 *   desconectaria a pessoa (§7.5.3).
 * - Acesso: 15 min. Renovação: 30 dias contados da autorização; a rotação troca os dois e NÃO estica o prazo (§9.3.2).
 *   Reapresentar uma renovação já trocada derruba a família (§4.3.1).
 * - Token preso a um recurso (RFC 8707), a uma pessoa e a uma empresa.
 *
 * - Trocar e renovar exigem que a pessoa ainda tenha vínculo ativo com a conta e a empresa. Quem saiu perde a autorização de
 *   vez: voltar à empresa não ressuscita o acesso. A cada chamada, quem confere vínculo e perfil é a F7-B3.
 *
 * Decisão de recusar que muda o banco (derrubar a família, registrar) é DEVOLVIDA pela transação e só depois vira erro: um
 * erro lançado lá dentro desfaria a revogação.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { PUBLIC_SCOPES, isPublicScope, type PublicScope } from '../../../shared/src/public-scopes.js';
import { isClientMetadataUrl, type ClientMetadata } from './client-metadata.js';
import { constantTimeEqual, isCodeVerifier, isS256Challenge, sha256Hex, verifyS256 } from './pkce.js';
import { appendRedirectParams, canonicalResource, isAcceptableIssuer, isAcceptableRedirectUri, matchesRegisteredRedirectUri, redirectTarget } from './redirect-uri.js';
import { OAuthError } from './types.js';

import type { ConnectionPermission } from '../connection-permissions/index.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { OAuthFamily, OAuthGrantSummary, OAuthRepository } from './oauth.repository.js';
import type { OAuthDenial } from './scope-situation.js';
import type {
  OAuthAuditAction,
  OAuthAuditEvent,
  OAuthClientKind,
  OAuthClientRecord,
  OAuthGrantRecord,
  OAuthIntrospection,
  OAuthRevocationReason,
  OAuthScope,
  OAuthTokenKind,
  OAuthTokenRecord,
  OAuthTokenResponse,
} from './types.js';

export const CODE_TTL_MS = 60_000;
export const ACCESS_TOKEN_TTL_MS = 15 * 60_000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000;

const CODE_PREFIX = 'dz23_oac_';
const TOKEN_PREFIX: Record<OAuthTokenKind, string> = { acesso: 'dz23_oat_', renovacao: 'dz23_ort_' };
const SECRET_PREFIX = 'dz23_ocs_';
const CLIENT_PREFIX = 'dz23_app_';
const MAX_STATE_LENGTH = 2048;
const MAX_SCOPE_LENGTH = 2000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

export interface OAuthResource {
  /** Endereço do recurso, como em `/.well-known/oauth-protected-resource` (ex.: `https://api…/mcp`). */
  uri: string;
  /** Escopos que fazem sentido nele. */
  scopes: readonly PublicScope[];
}

export interface OAuthServiceOptions {
  repository: OAuthRepository;
  /** Busca do documento do aplicativo (`ClientMetadataResolver`). */
  clientMetadata: { resolve(clientId: string): Promise<ClientMetadata> };
  issuer: string;
  resources: readonly OAuthResource[];
  now?: () => Date;
}

/** Parâmetros crus do pedido de autorização, como vieram na consulta (repetido = vetor = recusado). */
export type OAuthAuthorizationParams = Readonly<Record<string, unknown>>;

/** O que a tela de autorização mostra. Nome e domínio do aplicativo são dado de fora: mostre como texto. */
export interface OAuthAuthorizationRequest {
  client: { clientId: string; name: string; kind: OAuthClientKind; /** Domínio do documento (CIMD); `null` = cadastrado. */ domain: string | null };
  redirectUri: string;
  redirectHost: string;
  /** O retorno é para o próprio computador: a tela avisa que não dá para confirmar qual programa vai receber. */
  redirectLocal: boolean;
  scopes: PublicScope[];
  resource: string;
  /** Resumo do que foi mostrado; `approve` exige o mesmo valor. */
  requestHash: string;
}

export interface OAuthClientCredentials {
  clientId: string;
  /** Só cliente cadastrado com segredo. */
  clientSecret?: string | undefined;
}

interface ValidatedRequest {
  view: OAuthAuthorizationRequest;
  client: Pick<OAuthClientRecord, 'id' | 'kind' | 'clientId' | 'name' | 'redirectUris' | 'secretHash' | 'refreshAllowed'>;
  codeChallenge: string;
  state: string | undefined;
}

const TEXT = {
  client: 'Aplicativo desconhecido ou desativado.',
  redirect: 'O endereço de retorno não é um dos cadastrados pelo aplicativo.',
  repeated: 'O pedido traz um parâmetro repetido ou em formato inválido.',
  grant: 'O código ou token não vale mais. Autorize o aplicativo de novo.',
  secret: 'Não foi possível confirmar a identidade do aplicativo.',
  target: 'O recurso pedido não é o autorizado.',
  paused: 'O acesso está bloqueado por enquanto. Tente de novo mais tarde, sem autorizar outra vez.',
} as const;

export class OAuthService {
  private readonly repository: OAuthRepository;
  private readonly now: () => Date;
  private readonly resources: ReadonlyMap<string, ReadonlySet<PublicScope>>;

  constructor(private readonly options: OAuthServiceOptions) {
    if (!isAcceptableIssuer(options.issuer)) throw new Error('OAUTH_ISSUER_INVALID');
    this.resources = new Map(options.resources.map(({ uri, scopes }) => {
      if (canonicalResource(uri) !== uri) throw new Error('OAUTH_RESOURCE_INVALID');
      if (scopes.some((scope) => !isPublicScope(scope) || !PUBLIC_SCOPES[scope].oauth)) throw new Error('OAUTH_RESOURCE_SCOPE_INVALID');
      return [uri, new Set(scopes)];
    }));
    this.repository = options.repository;
    this.now = options.now ?? (() => new Date());
  }

  /* ---------------------------------------------------------------- Autorização */

  /** Confere o pedido e devolve o que a pessoa precisa ver. Não grava nada. */
  async startAuthorization(params: OAuthAuthorizationParams, scope: OAuthScope): Promise<OAuthAuthorizationRequest> {
    const request = await this.validate(params, scope);
    await this.assertScopeInUse(scope, request);
    return request.view;
  }

  /**
   * A pessoa permitiu (a rota garante sessão humana). Confere tudo de novo e exige o `requestHash` que ela viu: se o
   * documento do aplicativo mudou no meio, ninguém autoriza sem ver. O endereço devolvido leva o código: não registre.
   */
  async approve(input: OAuthScope & {
    params: OAuthAuthorizationParams; userId: string; requestHash: string; requestId: string;
    /** F7-K2: o que a conexão pode no catálogo e o registro na trilha, gravados na mesma transação da autorização. */
    connection?: { permission: ConnectionPermission; audit: (connectionId: string, transaction?: DatabaseTransaction) => Promise<void> } | undefined;
  }): Promise<{ redirectTo: string }> {
    const scope = { tenantId: input.tenantId, companyId: input.companyId };
    const request = await this.validate(input.params, scope);
    const { view, client, codeChallenge, state } = request;
    await this.assertScopeInUse(scope, request);
    if (!constantTimeEqual(view.requestHash, input.requestHash)) {
      throw new OAuthError('invalid_request', 'O pedido mudou desde que a tela foi aberta. Confira e autorize de novo.');
    }
    const now = this.now();
    const grant: OAuthGrantRecord = {
      ...scope, id: randomUUID(), userId: input.userId, clientRef: client.id, clientId: client.clientId, scopes: view.scopes, resource: view.resource,
      refreshAllowed: client.refreshAllowed, createdAt: now, lastUsedAt: null, revokedAt: null,
    };
    const code = opaque(CODE_PREFIX);
    const { connection } = input;
    const stored = await this.repository.authorize({
      client: { ...scope, ...client, disabledAt: null, createdBy: input.userId, createdAt: now },
      grant,
      code: {
        ...scope, id: randomUUID(), grantId: grant.id, codeHash: sha256Hex(code), codeChallenge, redirectUri: view.redirectUri,
        expiresAt: new Date(now.getTime() + CODE_TTL_MS), usedAt: null, createdAt: now,
      },
      event: event(grant, input.requestId, now, 'autorizacao_concedida', 'sucesso'),
      ...(connection ? { connection: {
        record: { ...scope, id: grant.id, kind: 'aplicativo' as const, ownerId: input.userId, ...connection.permission }, audit: (transaction) => connection.audit(grant.id, transaction),
      } } : {}),
    });
    if (!stored) throw new OAuthError('invalid_client', TEXT.client);
    return { redirectTo: appendRedirectParams(view.redirectUri, { code, state, iss: this.options.issuer }) };
  }

  /** A pessoa recusou: volta ao aplicativo com `access_denied`, sem gravar nada. */
  async deny(params: OAuthAuthorizationParams, scope: OAuthScope): Promise<{ redirectTo: string }> {
    const { view, state } = await this.validate(params, scope);
    return { redirectTo: appendRedirectParams(view.redirectUri, { error: 'access_denied', state, iss: this.options.issuer }) };
  }

  /** Conta ou empresa suspensa, encerrada ou sem cadastro não autoriza aplicativo novo. Recusar continua podendo. */
  private async assertScopeInUse(scope: OAuthScope, { view, state }: ValidatedRequest): Promise<void> {
    const denial = await this.repository.scopeDenial(scope);
    if (!denial) return;
    const error = denial.ends ? 'access_denied' : 'temporarily_unavailable';
    throw new OAuthError(error, denial.ends ? 'Esta empresa ou conta foi encerrada e não autoriza aplicativos.' : 'Esta empresa ou conta está suspensa. Autorize o aplicativo quando ela voltar.',
      appendRedirectParams(view.redirectUri, { error, state, iss: this.options.issuer }));
  }

  private async validate(params: OAuthAuthorizationParams, scope: OAuthScope): Promise<ValidatedRequest> {
    // Até aqui embaixo nada redireciona: sem aplicativo e retorno conferidos, o destino não é confiável.
    const clientId = single(params, 'client_id');
    const redirectUri = single(params, 'redirect_uri');
    if (!clientId) throw new OAuthError('invalid_request', 'O pedido não informa o aplicativo.');
    if (!redirectUri) throw new OAuthError('invalid_request', 'O pedido não informa o endereço de retorno.');
    const client = await this.client(scope, clientId);
    if (!matchesRegisteredRedirectUri(redirectUri, client.redirectUris)) throw new OAuthError('invalid_request', TEXT.redirect);

    // Começa vazio: a recusa de um state repetido ou grande demais não o devolve.
    let state: string | undefined = undefined;
    const refuse = (error: ConstructorParameters<typeof OAuthError>[0], message: string) =>
      new OAuthError(error, message, appendRedirectParams(redirectUri, { error, state, iss: this.options.issuer }));
    const read = (name: string) => {
      try {
        return single(params, name);
      } catch {
        throw refuse('invalid_request', TEXT.repeated);
      }
    };

    const rawState = read('state');
    if (rawState !== undefined && rawState.length > MAX_STATE_LENGTH) throw refuse('invalid_request', 'O parâmetro state é grande demais.');
    state = rawState;
    const responseType = read('response_type');
    if (responseType === undefined) throw refuse('invalid_request', 'O pedido não informa o tipo de resposta.');
    if (responseType !== 'code') throw refuse('unsupported_response_type', 'Só a resposta por código é aceita.');

    // Sem método, o RFC 7636 manda tratar como `plain`, que o OAuth 2.1 proíbe: recusado.
    const codeChallenge = read('code_challenge');
    if (read('code_challenge_method') !== 'S256' || codeChallenge === undefined || !isS256Challenge(codeChallenge)) {
      throw refuse('invalid_request', 'O pedido precisa de PKCE com o método S256.');
    }

    const requestedResource = read('resource');
    const resource = requestedResource === undefined ? null : canonicalResource(requestedResource);
    const resourceScopes = resource === null ? undefined : this.resources.get(resource);
    if (resource === null || !resourceScopes) throw refuse('invalid_target', 'O pedido precisa informar um recurso do DZ23.');

    const scopes = parseScopes(read('scope'));
    if (!scopes || !scopes.every((item) => resourceScopes.has(item))) throw refuse('invalid_scope', 'O pedido traz uma permissão que não existe neste recurso.');

    const target = redirectTarget(redirectUri);
    const view: Omit<OAuthAuthorizationRequest, 'requestHash'> = {
      client: { clientId: client.clientId, name: client.name, kind: client.kind, domain: client.kind === 'cimd' ? new URL(client.clientId).host : null },
      redirectUri,
      redirectHost: target.host,
      redirectLocal: target.local,
      scopes,
      resource,
    };
    const requestHash = createHash('sha256').update(JSON.stringify([scope.tenantId, scope.companyId, view, codeChallenge, state ?? null])).digest('hex');
    return { view: { ...view, requestHash }, client, codeChallenge, state };
  }

  private async client(scope: OAuthScope, clientId: string): Promise<ValidatedRequest['client']> {
    if (/^https?:/iu.test(clientId)) {
      if (!isClientMetadataUrl(clientId)) throw new OAuthError('invalid_client', TEXT.client);
      // Desativado pela empresa: nem busca o documento.
      if ((await this.repository.findClient(scope, clientId))?.disabledAt) throw new OAuthError('invalid_client', TEXT.client);
      const metadata = await this.options.clientMetadata.resolve(clientId);
      return { id: randomUUID(), kind: 'cimd', secretHash: null, ...metadata };
    }
    const client = await this.repository.findClient(scope, clientId);
    if (!client || client.disabledAt || client.kind !== 'cadastrado') throw new OAuthError('invalid_client', TEXT.client);
    return client;
  }

  /* ---------------------------------------------------------------- Tokens */

  async exchangeCode(input: OAuthClientCredentials & {
    code: string;
    codeVerifier: string;
    /** O OAuth 2.1 tirou este parâmetro da troca; cliente 2.0 ainda manda, e aí precisa ser idêntico (§10.2). */
    redirectUri?: string | undefined;
    resource?: string | undefined;
    requestId: string;
  }): Promise<OAuthTokenResponse> {
    if (!isCodeVerifier(input.codeVerifier)) throw new OAuthError('invalid_request', 'A troca precisa do code_verifier do PKCE.');
    const codeHash = sha256Hex(input.code);
    const located = isOpaque(input.code, CODE_PREFIX) ? await this.repository.findCode(codeHash) : undefined;
    if (!located) throw new OAuthError('invalid_grant', TEXT.grant);

    return this.decide(located, located.grantId, async (family) => {
      const now = this.familyNow(family);
      const refuse = this.refuser(family, input.requestId, now, 'codigo_recusado');
      const code = await family.code(codeHash);
      if (!code || !constantTimeEqual(code.codeHash, codeHash)) return refuse('invalid_grant', TEXT.grant, 'codigo_desconhecido');

      const identity = checkClient(family, input);
      if (identity) return refuse(...identity);
      if (input.redirectUri !== undefined && input.redirectUri !== code.redirectUri) return refuse('invalid_grant', TEXT.redirect, 'retorno_diferente');
      if (!sameResource(input.resource, family.grant.resource)) return refuse('invalid_target', TEXT.target, 'recurso_diferente');
      if (!verifyS256(input.codeVerifier, code.codeChallenge)) return refuse('invalid_grant', TEXT.grant, 'pkce_diferente');

      // Daqui para baixo o pedido é válido: só o estado do código decide.
      if (code.usedAt) {
        await this.revokeFamily(family, now, 'codigo_reutilizado', input.requestId);
        return refuse('invalid_grant', TEXT.grant, 'codigo_reutilizado');
      }
      if (family.grant.revokedAt) return refuse('invalid_grant', TEXT.grant, 'autorizacao_revogada');
      if (code.expiresAt.getTime() <= now.getTime()) return refuse('invalid_grant', TEXT.grant, 'codigo_vencido');
      const denial = await family.denial();
      if (denial) return this.refuseDenied(family, denial, now, input.requestId, 'codigo_recusado');

      await family.markCodeUsed(code.id, now);
      const response = await this.issue(family, now, family.grant.scopes, new Date(now.getTime() + REFRESH_TOKEN_TTL_MS));
      await family.audit(event(family.grant, input.requestId, now, 'codigo_trocado', 'sucesso'));
      return response;
    });
  }

  async refresh(input: OAuthClientCredentials & {
    refreshToken: string;
    /** Pode reduzir os escopos do novo token de acesso; nunca aumentar. */
    scope?: string | undefined;
    resource?: string | undefined;
    requestId: string;
  }): Promise<OAuthTokenResponse> {
    const tokenHash = sha256Hex(input.refreshToken);
    const located = isOpaque(input.refreshToken, TOKEN_PREFIX.renovacao) ? await this.repository.findToken(tokenHash) : undefined;
    if (!located || located.kind !== 'renovacao') throw new OAuthError('invalid_grant', TEXT.grant);

    return this.decide(located, located.familyId, async (family) => {
      const now = this.familyNow(family);
      const refuse = this.refuser(family, input.requestId, now, 'renovacao_recusada');
      const token = await family.token(tokenHash);
      if (!token || !constantTimeEqual(token.tokenHash, tokenHash)) return refuse('invalid_grant', TEXT.grant, 'renovacao_desconhecida');

      const identity = checkClient(family, input);
      if (identity) return refuse(...identity);
      if (token.usedAt && !family.grant.revokedAt) {
        await this.revokeFamily(family, now, 'renovacao_reutilizada', input.requestId);
        return refuse('invalid_grant', TEXT.grant, 'renovacao_reutilizada');
      }
      if (token.usedAt || token.revokedAt || family.grant.revokedAt) return refuse('invalid_grant', TEXT.grant, 'autorizacao_revogada');
      if (token.expiresAt.getTime() <= now.getTime()) return refuse('invalid_grant', TEXT.grant, 'renovacao_vencida');
      if (!sameResource(input.resource, token.resource)) return refuse('invalid_target', TEXT.target, 'recurso_diferente');
      const scopes = input.scope === undefined ? token.scopes : parseScopes(input.scope);
      if (!scopes || !scopes.every((scope) => token.scopes.includes(scope))) return refuse('invalid_scope', 'A renovação não pode pedir permissão nova.', 'escopo_maior');

      const denial = await family.denial();
      if (denial) return this.refuseDenied(family, denial, now, input.requestId, 'renovacao_recusada');

      await family.markRefreshUsed(token.id, now);
      await family.revokeAccessTokens(now, 'renovado');
      const response = await this.issue(family, now, scopes, token.expiresAt);
      await family.audit(event(family.grant, input.requestId, now, 'token_renovado', 'sucesso'));
      return response;
    });
  }

  /**
   * RFC 7009: revogar a renovação derruba a família; revogar o acesso derruba só ele. Token desconhecido não é erro.
   */
  async revoke(input: OAuthClientCredentials & { token: string; requestId: string }): Promise<void> {
    const kind = (['acesso', 'renovacao'] as const).find((item) => isOpaque(input.token, TOKEN_PREFIX[item]));
    const located = kind ? await this.repository.findToken(sha256Hex(input.token)) : undefined;
    if (!located || located.kind !== kind) return;
    await this.decide(located, located.familyId, async (family) => {
      const identity = checkClient(family, input, true);
      if (identity) return new OAuthError(identity[0], identity[1]);
      const now = this.now();
      if (located.kind === 'renovacao') await this.revokeFamily(family, now, 'aplicativo', input.requestId);
      else {
        await family.revokeToken(located.id, now, 'aplicativo');
        await family.audit(event(family.grant, input.requestId, now, 'token_revogado', 'sucesso', 'aplicativo'));
      }
      return null;
    });
  }

  /**
   * Uma consulta por chamada, sempre no banco: revogar vale na hora (decisão 8). Devolve só quem é e o teto de escopos; o
   * perfil da pessoa é lido por quem chama (F7-B3). Nunca lança por token inválido e nunca diz o motivo.
   */
  async introspect(token: string, resource: string): Promise<OAuthIntrospection> {
    if (!isOpaque(token, TOKEN_PREFIX.acesso)) return { active: false };
    const tokenHash = sha256Hex(token);
    const found = await this.repository.findToken(tokenHash);
    if (!found || !constantTimeEqual(found.tokenHash, tokenHash) || found.kind !== 'acesso' || found.revokedAt
      || found.expiresAt.getTime() <= this.now().getTime() || found.resource !== canonicalResource(resource)) return { active: false };
    return {
      active: true, tokenId: found.id, grantId: found.familyId, tenantId: found.tenantId, companyId: found.companyId, userId: found.userId,
      clientId: found.clientId, scopes: found.scopes, resource: found.resource, expiresAt: found.expiresAt,
    };
  }

  /* ---------------------------------------------------------------- Aplicativos conectados e cadastrados */

  /** Autorizações em uso. Com `userId`, só as da pessoa. */
  listGrants(scope: OAuthScope, userId?: string): Promise<OAuthGrantSummary[]> {
    return this.repository.listGrants(scope, userId);
  }

  /** "Desconectar". Com `userId`, só se a autorização for da pessoa. `false` = não existe (responda 404). */
  async revokeGrant(input: OAuthScope & { grantId: string; userId?: string; requestId: string }): Promise<boolean> {
    if (!UUID.test(input.grantId)) return false;
    return (await this.repository.withFamily(input, input.grantId, async (family) => {
      if (input.userId !== undefined && family.grant.userId !== input.userId) return false;
      await this.revokeFamily(family, this.now(), 'pessoa', input.requestId);
      return true;
    })) ?? false;
  }

  /** Cadastro manual de aplicativo na empresa. O segredo (se confidencial) aparece só nesta resposta. */
  async registerClient(input: OAuthScope & {
    name: string; redirectUris: string[]; confidential: boolean; actorId: string; requestId: string;
  }): Promise<{ client: OAuthClientRecord; clientSecret?: string }> {
    const name = input.name.trim();
    const redirectUris = [...new Set(input.redirectUris)];
    if (!name || name.length > 120) throw new OAuthError('invalid_request', 'Informe o nome do aplicativo (até 120 letras).');
    if (redirectUris.length === 0 || redirectUris.length > 20 || !redirectUris.every(isAcceptableRedirectUri)) {
      throw new OAuthError('invalid_request', 'Informe de 1 a 20 endereços de retorno em https (ou do próprio computador).');
    }
    const secret = input.confidential ? opaque(SECRET_PREFIX) : undefined;
    const now = this.now();
    const client: OAuthClientRecord = {
      tenantId: input.tenantId, companyId: input.companyId, id: randomUUID(), kind: 'cadastrado', clientId: `${CLIENT_PREFIX}${randomBytes(16).toString('hex')}`, name, redirectUris,
      secretHash: secret ? sha256Hex(secret) : null, refreshAllowed: true, disabledAt: null, createdBy: input.actorId, createdAt: now,
    };
    await this.repository.createClient(client, clientEvent(client, 'cliente_cadastrado', input.actorId, input.requestId, now));
    return { client, ...(secret ? { clientSecret: secret } : {}) };
  }

  /** Desativa o aplicativo e derruba as autorizações dele nesta empresa. */
  async disableClient(input: OAuthScope & { id: string; actorId: string; requestId: string }): Promise<boolean> {
    if (!UUID.test(input.id)) return false;
    const at = this.now();
    return this.repository.disableClient(input, input.id, {
      at, actorId: input.actorId, event: (client) => clientEvent(client, 'cliente_desativado', input.actorId, input.requestId, at),
      revoke: (family) => this.revokeFamily(family, at, 'cliente_desativado', input.requestId),
    });
  }

  /* ---------------------------------------------------------------- Internos */

  /** Roda a decisão com a família travada; o erro devolvido só é lançado depois de a transação gravar. */
  private async decide<T>(scope: OAuthScope, grantId: string, work: (family: OAuthFamily) => Promise<T | OAuthError>): Promise<T> {
    const outcome = await this.repository.withFamily(scope, grantId, work);
    if (outcome === undefined) throw new OAuthError('invalid_grant', TEXT.grant);
    if (outcome instanceof OAuthError) throw outcome;
    return outcome;
  }

  /**
   * Com mais de um servidor, o que renova pode estar com o relógio atrás do que trocou o código. Dentro da família o tempo não
   * volta: senão o token novo teria "mais de 30 dias" e o banco recusaria a gravação.
   */
  private familyNow(family: OAuthFamily): Date {
    return new Date(Math.max(this.now().getTime(), (family.grant.lastUsedAt ?? family.grant.createdAt).getTime()));
  }

  /** A pessoa saiu ou a empresa encerrou: a família cai. Suspensão: nada é gasto nem derrubado, e os mesmos tokens valem na volta. */
  private async refuseDenied(family: OAuthFamily, denial: OAuthDenial, at: Date, requestId: string, action: OAuthAuditAction): Promise<OAuthError> {
    await applyDenial(family, denial, at, requestId, action);
    if (!denial.ends) return new OAuthError('temporarily_unavailable', TEXT.paused);
    await family.audit(event(family.grant, requestId, at, action, 'recusado', denial.reason));
    return new OAuthError('invalid_grant', TEXT.grant);
  }

  private refuser(family: OAuthFamily, requestId: string, now: Date, action: OAuthAuditAction) {
    return async (error: OAuthError['error'], message: string, reason: string): Promise<OAuthError> => {
      await family.audit(event(family.grant, requestId, now, action, 'recusado', reason));
      return new OAuthError(error, message);
    };
  }

  private async revokeFamily(family: OAuthFamily, at: Date, reason: OAuthRevocationReason, requestId: string): Promise<void> {
    await revokeFamily(family, at, reason, requestId);
  }

  private async issue(family: OAuthFamily, now: Date, scopes: PublicScope[], refreshExpiresAt: Date): Promise<OAuthTokenResponse> {
    const { grant } = family;
    const make = async (kind: OAuthTokenKind, tokenScopes: PublicScope[], expiresAt: Date): Promise<string> => {
      const token = opaque(TOKEN_PREFIX[kind]);
      const record: OAuthTokenRecord = {
        id: randomUUID(), tenantId: grant.tenantId, companyId: grant.companyId, familyId: grant.id, kind, tokenHash: sha256Hex(token), userId: grant.userId, clientId: grant.clientId,
        scopes: tokenScopes, resource: grant.resource, expiresAt, usedAt: null, revokedAt: null, createdAt: now,
      };
      await family.insertToken(record);
      return token;
    };
    const accessExpiresAt = new Date(Math.min(now.getTime() + ACCESS_TOKEN_TTL_MS, refreshExpiresAt.getTime()));
    const accessToken = await make('acesso', scopes, accessExpiresAt);
    const refreshToken = grant.refreshAllowed ? await make('renovacao', grant.scopes, refreshExpiresAt) : undefined;
    await family.touch(now);
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: Math.floor((accessExpiresAt.getTime() - now.getTime()) / 1000),
      scope: scopes.join(' '),
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
    };
  }
}

async function revokeFamily(family: OAuthFamily, at: Date, reason: OAuthRevocationReason, requestId: string): Promise<void> {
  if (family.grant.revokedAt) return;
  await family.revoke(at, reason);
  await family.audit(event(family.grant, requestId, at, 'familia_revogada', 'sucesso', reason));
}

/**
 * R-F7-60, com a família travada: encerrou ou saiu, derruba; suspensa, só registra a recusa. O aplicativo insiste a cada chamada,
 * então a mesma recusa seguida entra uma vez só na trilha.
 */
export async function applyDenial(family: OAuthFamily, denial: OAuthDenial, at: Date, requestId: string, action: OAuthAuditAction): Promise<void> {
  if (denial.ends) await revokeFamily(family, at, denial.reason, requestId);
  else if (!family.grant.revokedAt && await family.lastRefusal() !== denial.reason) await family.audit(event(family.grant, requestId, at, action, 'recusado', denial.reason));
}

/** Parâmetro repetido ou que não é texto é recusado (OAuth 2.1 §4.1.2.1); vazio conta como ausente. */
function single(params: OAuthAuthorizationParams, name: string): string | undefined {
  const value = Object.hasOwn(params, name) ? params[name] : undefined;
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string') throw new OAuthError('invalid_request', TEXT.repeated);
  return value;
}

/** `null` = vazio, grande demais, desconhecido ou fora do OAuth. */
function parseScopes(value: string | undefined): PublicScope[] | null {
  if (!value || value.length > MAX_SCOPE_LENGTH) return null;
  const scopes = [...new Set(value.split(' ').filter(Boolean))];
  return scopes.length > 0 && scopes.every((scope): scope is PublicScope => isPublicScope(scope) && PUBLIC_SCOPES[scope].oauth) ? scopes : null;
}

function sameResource(requested: string | undefined, granted: string): boolean {
  return requested === undefined || canonicalResource(requested) === granted;
}

/**
 * O aplicativo que apresenta é o da autorização, está ativo e provou o segredo (se tiver)? `null` = sim. A revogação aceita
 * aplicativo desativado: derrubar acesso nunca é negado por isso.
 */
function checkClient(family: OAuthFamily, input: OAuthClientCredentials, allowDisabled = false): [OAuthError['error'], string, string] | null {
  const { client, grant } = family;
  if (input.clientId !== grant.clientId) return ['invalid_grant', TEXT.grant, 'aplicativo_diferente'];
  if (client.secretHash === null ? input.clientSecret !== undefined : !constantTimeEqual(sha256Hex(input.clientSecret ?? ''), client.secretHash)) {
    return ['invalid_client', TEXT.secret, 'segredo_invalido'];
  }
  return client.disabledAt && !allowDisabled ? ['invalid_client', TEXT.client, 'aplicativo_desativado'] : null;
}

function opaque(prefix: string): string {
  return `${prefix}${randomBytes(32).toString('base64url')}`;
}

function isOpaque(value: string, prefix: string): boolean {
  return value.length === prefix.length + 43 && value.startsWith(prefix) && /^[A-Za-z0-9_-]+$/u.test(value);
}

function event(grant: OAuthGrantRecord, requestId: string, at: Date, action: OAuthAuditAction, outcome: OAuthAuditEvent['outcome'], reasonCode: string | null = null): OAuthAuditEvent {
  return {
    id: randomUUID(), tenantId: grant.tenantId, companyId: grant.companyId, action, outcome, reasonCode, grantId: grant.id, clientId: grant.clientId, userId: grant.userId,
    requestId, occurredAt: at,
  };
}

function clientEvent(client: OAuthClientRecord, action: OAuthAuditAction, actorId: string, requestId: string, at: Date): OAuthAuditEvent {
  return {
    id: randomUUID(), tenantId: client.tenantId, companyId: client.companyId, action, outcome: 'sucesso', reasonCode: null, grantId: null, clientId: client.clientId, userId: actorId,
    requestId, occurredAt: at,
  };
}
