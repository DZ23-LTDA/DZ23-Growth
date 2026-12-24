/**
 * F7-B3 (REQ-F7-031; ADR-0011 §3.3): a decisão da pessoa. Monta o que a tela mostra e só autoriza o que foi mostrado, para a mesma
 * pessoa, na mesma sessão e empresa.
 *
 * - `formToken` liga a resposta à tela que a pessoa abriu (HMAC de sessão, pessoa, empresa e pedido; vale 10 minutos).
 * - O escopo só diminui: a pessoa escolhe entre os pedidos, e só os que o perfil dela alcança agora.
 * - O que muda dado, avisa para fora ou propõe ação nunca vem marcado.
 * - Conexão que alcança o catálogo de funções (assistente, ou aplicativo que pediu um grupo) mostra as três escolhas da F7-K2. Quem não escolhe
 *   fica com só consultar. Aplicativo que só pediu os nomes antigos não ganha o catálogo: a pessoa não viu essa escolha.
 * - Permitir exige que a pessoa tenha entrado no DZ23 há no máximo 15 minutos (renovar a sessão e trocar de empresa não contam).
 *
 * O endereço devolvido por `decide` leva o código: quem chama não registra (R-F7-24).
 */
import { createHmac } from 'node:crypto';

import { PUBLIC_SCOPES, groupOfScope } from '../../../shared/src/public-scopes.js';
import { decideAccess } from '../access-control/access-policy.js';
import { ConnectionError, DEFAULT_LIMITS, TRUTH_TEXT, chosenPairs, connectionOptions, groupOfPair, isMcpResource } from '../connection-permissions/index.js';
import { CATALOG_VERSION } from '../function-catalog/index.js';
import { constantTimeEqual } from './pkce.js';
import { OAuthError } from './types.js';

import type { PublicScope } from '../../../shared/src/public-scopes.js';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { AuditHook } from '../audit-trail/index.js';
import type { ConnectionCard, ConnectionChoiceInput, ConnectionLimits } from '../connection-permissions/index.js';
import type { OAuthAuthorizationParams, OAuthAuthorizationRequest, OAuthService } from './oauth.service.js';
import type { OAuthScope } from './types.js';

export const CONSENT_FORM_TTL_MS = 10 * 60_000;
export const CONSENT_SESSION_MAX_AGE_MS = 15 * 60_000;

export type ConsentErrorCode = 'OAUTH_CONSENT_FORM_INVALID' | 'OAUTH_CONSENT_SESSION_NOT_RECENT' | 'OAUTH_CONSENT_COMPANY_CHANGED' | 'OAUTH_CONSENT_SCOPES_INVALID';

const ERRORS: Readonly<Record<ConsentErrorCode, readonly [status: number, message: string]>> = {
  OAUTH_CONSENT_FORM_INVALID: [403, 'Esta autorização expirou ou não foi aberta por você. Volte ao aplicativo e comece de novo.'],
  OAUTH_CONSENT_SESSION_NOT_RECENT: [403, 'Por segurança, entre de novo no DZ23 para autorizar um aplicativo.'],
  OAUTH_CONSENT_COMPANY_CHANGED: [409, 'Você trocou de empresa depois de abrir esta tela. Confira a empresa e autorize de novo.'],
  OAUTH_CONSENT_SCOPES_INVALID: [422, 'Marque ao menos uma permissão, entre as pedidas e que você também tem.'],
};

export class ConsentError extends Error {
  readonly statusCode: number;

  constructor(readonly code: ConsentErrorCode) {
    super(ERRORS[code][1]);
    this.name = 'ConsentError';
    this.statusCode = ERRORS[code][0];
  }
}

export interface ConsentPerson extends OAuthScope {
  userId: string;
  sessionId: string;
  /** Quando a pessoa entrou (início da sessão). */
  sessionStartedAt: Date;
  access: EffectiveAccess;
}

export interface ConsentPermission {
  scope: PublicScope;
  label: string;
  changesData: boolean;
  /** Falso: a pessoa não tem esta permissão nesta empresa; não dá para marcar. */
  available: boolean;
  preselected: boolean;
}

export interface ConsentView extends OAuthAuthorizationRequest {
  company: { id: string; name: string };
  permissions: ConsentPermission[];
  warnings: string[];
  limits: string[];
  duration: string;
  howToDisconnect: string;
  recentSession: boolean;
  formToken: string;
  /** F7-K2: as escolhas do catálogo de funções; `null` = este aplicativo não o alcança. */
  connection: (ReturnType<typeof connectionOptions> & { requestedGroups: string[]; defaultChoice: 'consultar'; limits: ConnectionLimits; truth: string }) | null;
}

export interface ConsentDecision {
  params: OAuthAuthorizationParams;
  requestHash: string;
  formToken: string;
  companyId: string;
  decision: 'permitir' | 'recusar';
  scopes: readonly string[];
  connection?: ConnectionChoiceInput | undefined;
}

const LIMITS = [
  'O aplicativo nunca vê mais do que você vê. Se o seu acesso mudar, o dele muda na hora.',
  'Ele não aprova, não paga, não emite nota e não exclui nada por você.',
  'Ele só alcança a empresa mostrada aqui.',
];
const CONNECTION_LIMITS = [
  LIMITS[0]!,
  'Acima dos limites de valor e de quantidade, ele para e pede o seu toque no DZ23. Dinheiro para fora e mudança de acesso sempre pedem.',
  LIMITS[2]!,
];

/** Esta conexão usa o catálogo de funções? */
const reachesCatalog = ({ resource, scopes }: Pick<OAuthAuthorizationRequest, 'resource' | 'scopes'>): boolean =>
  isMcpResource(resource) || scopes.some((scope) => scope === 'actions:propose' || groupOfScope(scope) !== undefined);

export class ConsentService {
  constructor(private readonly options: {
    oauth: Pick<OAuthService, 'startAuthorization' | 'approve' | 'deny'>;
    /** Segredo do servidor; a chave do formulário é derivada dele. */
    secret: string;
    companyName: (scope: OAuthScope) => Promise<string>;
    /** As fichas do catálogo de funções. */
    cards: () => readonly ConnectionCard[];
    now?: () => Date;
  }) {}

  async view(params: OAuthAuthorizationParams, person: ConsentPerson): Promise<ConsentView> {
    const request = await this.options.oauth.startAuthorization(readable(params), person);
    const expiresAt = this.now().getTime() + CONSENT_FORM_TTL_MS;
    const warnings = [
      ...(request.redirectLocal ? ['A resposta vai para um programa neste computador, e não dá para confirmar qual. Continue só se foi você que começou este pedido agora.'] : []),
      ...(request.client.kind === 'cimd' ? ['O nome do aplicativo foi escrito por quem o fez; o DZ23 não o verificou. Confira o endereço.'] : []),
    ];
    const catalog = reachesCatalog(request);
    return {
      ...request, company: { id: person.companyId, name: await this.options.companyName(person) }, permissions: request.scopes.filter((scope) => groupOfScope(scope) === undefined).map((scope) => permissionOf(scope, person)), warnings, limits: catalog ? CONNECTION_LIMITS : LIMITS,
      duration: 'Vale por até 30 dias. Depois disso, o aplicativo pede sua autorização de novo.',
      howToDisconnect: 'Para desligar quando quiser: Desenvolvedores, Aplicativos conectados, Desconectar. Vale na hora.',
      recentSession: this.isRecent(person), formToken: `${expiresAt}.${this.sign(person, request.requestHash, expiresAt)}`,
      connection: catalog ? {
        ...connectionOptions(this.options.cards(), person.userId, person.access), requestedGroups: request.scopes.flatMap((scope) => groupOfScope(scope) ?? []), defaultChoice: 'consultar', limits: { ...DEFAULT_LIMITS }, truth: TRUTH_TEXT,
      } : null,
    };
  }

  /** `audit`: a trilha do DZ23, gravada na mesma transação da autorização. */
  async decide(input: ConsentDecision, person: ConsentPerson, requestId: string, audit: AuditHook): Promise<{ redirectTo: string }> {
    if (input.companyId !== person.companyId) throw new ConsentError('OAUTH_CONSENT_COMPANY_CHANGED');
    this.checkForm(input, person);
    const params = readable(input.params);
    const shown = await this.options.oauth.startAuthorization(params, person);
    // O pedido ou o documento do aplicativo mudou desde a tela: ninguém autoriza sem ver.
    if (!constantTimeEqual(shown.requestHash, input.requestHash)) throw new OAuthError('invalid_request', 'O pedido mudou desde que a tela foi aberta. Confira e autorize de novo.');
    if (input.decision === 'recusar') return this.options.oauth.deny(params, person);

    if (!this.isRecent(person)) throw new ConsentError('OAUTH_CONSENT_SESSION_NOT_RECENT');
    const chosen = shown.scopes.filter((scope) => input.scopes.includes(scope));
    const catalog = reachesCatalog(shown);
    const allowed = this.allowedOf(input, person, catalog);
    // Grupo se escolhe em `connection`, nunca na lista de permissões: aqui ele é recusado como o que a pessoa não tem.
    if (chosen.length + allowed.length === 0 || chosen.length !== new Set(input.scopes).size || !chosen.every((scope) => permissionOf(scope, person).available)) throw new ConsentError('OAUTH_CONSENT_SCOPES_INVALID');
    const reduced = { ...params, scope: [...chosen, ...new Set(allowed.map((pair) => `grupo:${groupOfPair(pair)}`))].join(' ') };
    const { requestHash, client, redirectUri } = await this.options.oauth.startAuthorization(reduced, person);
    // Entre as duas leituras só o escopo pode ter mudado.
    if (client.name !== shown.client.name || redirectUri !== shown.redirectUri) throw new ConsentError('OAUTH_CONSENT_FORM_INVALID');
    const permission = { allowed, catalogVersion: CATALOG_VERSION, limits: { ...DEFAULT_LIMITS } };
    return this.options.oauth.approve({
      tenantId: person.tenantId, companyId: person.companyId, params: reduced, userId: person.userId, requestHash, requestId,
      connection: {
        permission,
        audit: (connectionId, transaction) => audit([{
          action: 'connection.create', resource: 'connection', recordId: connectionId, summary: `Autorizou o aplicativo "${client.name}".`, after: { allowed: [...allowed], catalogVersion: permission.catalogVersion, ...permission.limits },
        }], transaction),
      },
    });
  }

  private allowedOf(input: ConsentDecision, person: ConsentPerson, catalog: boolean) {
    if (!catalog) {
      if (input.connection) throw new ConsentError('OAUTH_CONSENT_SCOPES_INVALID');
      return [];
    }
    try {
      return chosenPairs(input.connection, this.options.cards(), person.userId, person.access);
    } catch (error) {
      throw error instanceof ConnectionError ? new ConsentError('OAUTH_CONSENT_SCOPES_INVALID') : error;
    }
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private isRecent(person: ConsentPerson): boolean {
    return isRecentSession(person.sessionStartedAt, this.now());
  }

  private checkForm(input: ConsentDecision, person: ConsentPerson): void {
    const [, expires, signature] = /^(\d{13})\.([A-Za-z0-9_-]{43})$/u.exec(input.formToken) ?? [];
    const expiresAt = Number(expires);
    if (!signature || !constantTimeEqual(signature, this.sign(person, input.requestHash, expiresAt)) || expiresAt <= this.now().getTime()) throw new ConsentError('OAUTH_CONSENT_FORM_INVALID');
  }

  private sign(person: ConsentPerson, requestHash: string, expiresAt: number): string {
    const key = createHmac('sha256', this.options.secret).update('dz23/oauth/consentimento/v1').digest();
    return createHmac('sha256', key).update(JSON.stringify([person.sessionId, person.userId, person.tenantId, person.companyId, requestHash, expiresAt])).digest('base64url');
  }
}

/** Entrou no DZ23 há no máximo 15 minutos? O relógio de quem abriu a sessão pode estar um pouco à frente. */
export function isRecentSession(startedAt: Date, now: Date): boolean {
  const age = now.getTime() - startedAt.getTime();
  return age >= -60_000 && age <= CONSENT_SESSION_MAX_AGE_MS;
}

/** Caractere de controle não existe em pedido legítimo e o banco o recusaria com erro 500. */
function readable(params: OAuthAuthorizationParams): OAuthAuthorizationParams {
  for (const value of Object.values(params)) if (typeof value === 'string' && /\p{Cc}/u.test(value)) throw new OAuthError('invalid_request', 'O pedido traz um parâmetro repetido ou em formato inválido.');
  return params;
}

function permissionOf(scope: PublicScope, { access, userId }: ConsentPerson): ConsentPermission {
  const { label, access: targets } = PUBLIC_SCOPES[scope];
  const available = targets.some(({ resource, actions }) => actions.some((action) => decideAccess(userId, access, { resource, action }).allowed));
  const changesData = targets.some(({ actions }) => actions.some((action) => action !== 'view'));
  return { scope, label, changesData, available, preselected: available && !changesData };
}
