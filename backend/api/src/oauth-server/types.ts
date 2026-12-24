/**
 * F7-A5 (REQ-F7-031; ADR-0011): tipos do servidor OAuth 2.1 próprio, usado pela API pública e pelo MCP.
 *
 * Família = uma autorização (`oauth_grants`): pessoa + empresa + aplicativo + escopos + recurso. O código e todos os tokens
 * que nascem dela apontam para ela, e revogar a família derruba todos.
 */
import type { PublicScope } from '../../../shared/src/public-scopes.js';

export type OAuthScope = { tenantId: string; companyId: string };

/** Códigos de erro do OAuth 2.1 (§3.2.4 e §4.1.2.1) e do RFC 8707 (`invalid_target`). */
export type OAuthErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'invalid_scope'
  | 'invalid_target'
  | 'unauthorized_client'
  | 'unsupported_response_type'
  | 'access_denied'
  /** Conta ou empresa suspensa. Não é `invalid_grant` de propósito: com ele o aplicativo jogaria fora um token que volta a valer. */
  | 'temporarily_unavailable';

/** O resto é 400 (RFC 6749 §5.2). 	emporarily_unavailable é o 503 do OAuth (§4.1.2.1): o aplicativo tenta depois e guarda a autorização. */
const STATUS: Partial<Record<OAuthErrorCode, number>> = { invalid_client: 401, temporarily_unavailable: 503 };

/**
 * Erro do servidor OAuth. A mensagem é texto fixo: nunca leva token, código, segredo nem o valor recebido.
 * `redirectTo` só existe quando o aplicativo e o endereço de retorno JÁ foram conferidos; sem ele, mostre o erro à pessoa e
 * não redirecione (OAuth 2.1 §4.1.2.1).
 */
export class OAuthError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(readonly error: OAuthErrorCode, message: string, readonly redirectTo?: string) {
    super(message);
    this.name = 'OAuthError';
    this.code = `OAUTH_${error.toUpperCase()}`;
    this.statusCode = STATUS[error] ?? 400;
  }
}

export type OAuthClientKind = 'cadastrado' | 'cimd';

export interface OAuthClientRecord extends OAuthScope {
  id: string;
  kind: OAuthClientKind;
  /** Identificador público: gerado (cadastrado) ou o endereço HTTPS do documento (CIMD). */
  clientId: string;
  name: string;
  redirectUris: string[];
  /** SHA-256 do segredo; `null` = cliente público. */
  secretHash: string | null;
  refreshAllowed: boolean;
  disabledAt: Date | null;
  createdBy: string;
  createdAt: Date;
}

export type OAuthRevocationReason =
  | 'codigo_reutilizado'
  | 'renovacao_reutilizada'
  | 'renovado'
  | 'aplicativo'
  | 'pessoa'
  | 'pessoa_sem_acesso'
  | 'empresa_encerrada'
  | 'conta_encerrada'
  | 'cliente_desativado';

export interface OAuthGrantRecord extends OAuthScope {
  /** É também o id da família de tokens. */
  id: string;
  userId: string;
  clientRef: string;
  clientId: string;
  scopes: PublicScope[];
  resource: string;
  refreshAllowed: boolean;
  createdAt: Date;
  /** Última troca ou renovação; `null` = autorizado, mas o código nunca foi trocado. */
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

export interface OAuthCodeRecord extends OAuthScope {
  id: string;
  grantId: string;
  codeHash: string;
  codeChallenge: string;
  redirectUri: string;
  expiresAt: Date;
  usedAt: Date | null;
  createdAt: Date;
}

export type OAuthTokenKind = 'acesso' | 'renovacao';

export interface OAuthTokenRecord extends OAuthScope {
  id: string;
  /** = `OAuthGrantRecord.id`. */
  familyId: string;
  kind: OAuthTokenKind;
  tokenHash: string;
  userId: string;
  clientId: string;
  scopes: PublicScope[];
  resource: string;
  expiresAt: Date;
  /** Só na renovação: quando foi trocada por outra. */
  usedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

export type OAuthAuditAction =
  | 'cliente_cadastrado'
  | 'cliente_desativado'
  | 'autorizacao_concedida'
  | 'codigo_trocado'
  | 'codigo_recusado'
  | 'token_renovado'
  | 'renovacao_recusada'
  | 'token_revogado'
  | 'familia_revogada'
  /** Chamada do aplicativo recusada com o token de pé (empresa ou conta suspensa; F7-C2). */
  | 'acesso_recusado';

/** Evento só-inserção: ids e códigos, nunca token, código, segredo, `state` nem endereço de retorno. */
export interface OAuthAuditEvent extends OAuthScope {
  id: string;
  action: OAuthAuditAction;
  outcome: 'sucesso' | 'recusado';
  reasonCode: string | null;
  grantId: string | null;
  clientId: string;
  /** Pessoa da autorização (ou quem cadastrou/desativou o aplicativo). */
  userId: string;
  requestId: string;
  occurredAt: Date;
}

/** Resposta da troca e da renovação (OAuth 2.1 §3.2.3). A rota responde com `Cache-Control: no-store` e nunca registra. */
export interface OAuthTokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  scope: string;
  refresh_token?: string;
}

export type OAuthIntrospection =
  | { active: false }
  | {
      active: true;
      tokenId: string;
      grantId: string;
      tenantId: string;
      companyId: string;
      userId: string;
      clientId: string;
      scopes: PublicScope[];
      resource: string;
      expiresAt: Date;
    };
