/**
 * F7-B3: endereços e documentos públicos do servidor OAuth (RFC 8414 e RFC 9728) e o desafio `WWW-Authenticate`. Só texto fixo e
 * nomes de escopo: nada aqui vem do pedido.
 */
import { OAUTH_SCOPE_KEYS, groupOfScope } from '../../../shared/src/public-scopes.js';

import type { PublicScope } from '../../../shared/src/public-scopes.js';
import type { OAuthResource } from './oauth.service.js';

/** Os dois recursos do DZ23. Token de um não serve no outro. */
export type DelegatedResourceKey = 'api' | 'mcp';

export const RESOURCE_PATHS: Readonly<Record<DelegatedResourceKey, string>> = { api: '/api/v1', mcp: '/mcp' };

/** O assistente (MCP) usa os grupos do catálogo (F7-K2) e os nomes de leitura que já existiam; a API também cadastra por rota direta. */
export const RESOURCE_SCOPES: Readonly<Record<DelegatedResourceKey, readonly PublicScope[]>> = {
  api: OAUTH_SCOPE_KEYS.filter((scope) => scope !== 'actions:propose'),
  mcp: ['contacts:read', 'products:read', 'sales:read', 'balances:read', 'receivables:read', 'payables:read', 'fiscal:read', 'inventory:read', 'reports:read', 'actions:propose', ...OAUTH_SCOPE_KEYS.filter((scope) => groupOfScope(scope) !== undefined)],
};

export interface OAuthEndpoints {
  issuer: string;
  resources: Readonly<Record<DelegatedResourceKey, string>>;
}

/** O emissor é só a origem da API pública: sem caminho, os metadados ficam no endereço padrão. */
export function oauthEndpoints(apiPublicUrl: string): OAuthEndpoints {
  const issuer = new URL(apiPublicUrl).origin;
  return { issuer, resources: { api: `${issuer}${RESOURCE_PATHS.api}`, mcp: `${issuer}${RESOURCE_PATHS.mcp}` } };
}

export function oauthResources(endpoints: OAuthEndpoints): OAuthResource[] {
  return (['api', 'mcp'] as const).map((key) => ({ uri: endpoints.resources[key], scopes: RESOURCE_SCOPES[key] }));
}

export function authorizationServerMetadata({ issuer }: OAuthEndpoints) {
  const clientAuthentication = ['none', 'client_secret_basic', 'client_secret_post'];
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    scopes_supported: [...OAUTH_SCOPE_KEYS],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: clientAuthentication,
    revocation_endpoint_auth_methods_supported: clientAuthentication,
    code_challenge_methods_supported: ['S256'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

/** `scopes_supported` é o mínimo para começar: só leitura. O que grava é pedido depois, pelo desafio (MCP, "Scope Selection Strategy"). */
export function protectedResourceMetadata({ issuer, resources }: OAuthEndpoints, key: DelegatedResourceKey) {
  return {
    resource: resources[key],
    authorization_servers: [issuer],
    scopes_supported: RESOURCE_SCOPES[key].filter((scope) => scope.endsWith(':read') || (key === 'mcp' && scope === 'grupo:consultar')),
    bearer_methods_supported: ['header'],
    resource_name: key === 'api' ? 'API do DZ23' : 'DZ23 para assistentes (MCP)',
  };
}

export function bearerChallenge({ issuer }: OAuthEndpoints, key: DelegatedResourceKey, options: { error?: 'invalid_token' | 'insufficient_scope'; scope?: PublicScope | undefined } = {}): string {
  return `Bearer ${[
    ...(options.error ? [`error="${options.error}"`] : []),
    `resource_metadata="${issuer}/.well-known/oauth-protected-resource${RESOURCE_PATHS[key]}"`,
    ...(options.scope ? [`scope="${options.scope}"`] : []),
  ].join(', ')}`;
}
