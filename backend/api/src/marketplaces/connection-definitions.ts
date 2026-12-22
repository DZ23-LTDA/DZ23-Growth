/**
 * F7-A6 (REQ-F7-039, REQ-F7-060): a conexão da empresa com a loja.
 *
 * A credencial fica só no cofre que já existe: `integration_connections`, envelope AES-256-GCM preso à empresa e à conexão
 * (`IntegrationCredentialCrypto.encryptCredentialSet`). A chave do APLICATIVO do DZ23 em cada loja é do servidor, não da
 * empresa, e entra pelo ambiente junto com o adaptador real (C6, E5).
 */
import { IntegrationConnectionError } from '../integration-connections/integration-connection.errors.js';
import { marketplaceProfile } from './capabilities.js';
import { MARKETPLACE_IDS, MarketplaceError, type MarketplaceFailureKind, type MarketplaceGrant, type MarketplaceId } from './marketplace.port.js';

import type { IntegrationCredentialSet } from '../integration-connections/integration-connection.types.js';
import type { IntegrationProviderDefinition } from '../integration-connections/integration-provider.registry.js';

/** Campos de `grantToCredentialSet`. `accessToken` é também a chave fixa da loja que não tem autorização. */
const GRANT_OPTIONAL = ['refreshToken', 'expiresAt', 'refreshExpiresAt', 'externalStoreId'] as const;

/**
 * `notificationSecret`: segredo do aviso que é da EMPRESA (o de quem assina com a chave do aplicativo fica no ambiente).
 * `storeAddress`: endereço da loja, quando a API é por loja.
 */
const FIELDS: Readonly<Record<MarketplaceId, { required: readonly string[]; optional: readonly string[] }>> = {
  mercado_livre: { required: ['accessToken'], optional: GRANT_OPTIONAL },
  shopee: { required: ['accessToken'], optional: GRANT_OPTIONAL },
  nuvemshop: { required: ['accessToken', 'externalStoreId'], optional: [] },
  tray: { required: ['accessToken', 'refreshToken', 'expiresAt', 'storeAddress'], optional: ['refreshExpiresAt', 'externalStoreId'] },
  shopify: { required: ['accessToken', 'storeAddress'], optional: GRANT_OPTIONAL },
  loja_integrada: { required: ['accessToken'], optional: ['notificationSecret'] },
  hotmart: { required: ['clientId', 'clientSecret', 'notificationSecret'], optional: ['accessToken', 'expiresAt'] },
};

/**
 * As sete lojas no registro de integrações. Enquanto não há adaptador real, conectar responde 409 CONNECTION_REQUIRED ("pronto,
 * aguardando credencial") e nada é gravado: conexão que ninguém conferiu nunca aparece como conectada. C6 e E5 trocam
 * `validateCredentialSet` pelo teste na própria loja.
 */
export function marketplaceIntegrationDefinitions(): IntegrationProviderDefinition[] {
  return MARKETPLACE_IDS.map((id) => ({
    id,
    displayName: marketplaceProfile(id).displayName,
    credentialFields: FIELDS[id].required,
    optionalCredentialFields: FIELDS[id].optional,
    validate: async () => {
      throw new IntegrationConnectionError('INTEGRATION_CREDENTIAL_SET_REQUIRED', 'A conexão com a loja usa um conjunto de credenciais.', 400);
    },
    validateCredentialSet: async () => {
      throw new IntegrationConnectionError('CONNECTION_REQUIRED', 'Integração pronta, aguardando a credencial da loja. Ainda não é possível conectar.', 409);
    },
  }));
}

export function grantToCredentialSet(grant: MarketplaceGrant): IntegrationCredentialSet {
  return {
    accessToken: grant.accessToken,
    ...(grant.refreshToken !== null ? { refreshToken: grant.refreshToken } : {}),
    ...(grant.expiresAt ? { expiresAt: grant.expiresAt.toISOString() } : {}),
    ...(grant.refreshExpiresAt ? { refreshExpiresAt: grant.refreshExpiresAt.toISOString() } : {}),
    ...(grant.externalStoreId !== null ? { externalStoreId: grant.externalStoreId } : {}),
  };
}

function storedDate(value: string | undefined): Date | null {
  if (value === undefined) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new MarketplaceError('not_attempted', 'MARKETPLACE_CONNECTION_REQUIRED');
  return date;
}

export function grantFromCredentialSet(set: IntegrationCredentialSet): MarketplaceGrant {
  if (!set.accessToken) throw new MarketplaceError('not_attempted', 'MARKETPLACE_CONNECTION_REQUIRED');
  return {
    accessToken: set.accessToken,
    refreshToken: set.refreshToken ?? null,
    expiresAt: storedDate(set.expiresAt),
    refreshExpiresAt: storedDate(set.refreshExpiresAt),
    externalStoreId: set.externalStoreId ?? null,
  };
}

export type MarketplaceConnectionState = 'CONNECTION_REQUIRED' | 'CONNECTED' | 'DEGRADED' | 'FAILED' | 'OPERATIONAL';

/**
 * Estado honesto (REQ-F7-060). `realJourneyAt` é a data da jornada REAL gravada na tabela de evidência, nunca um botão;
 * simulação não conta. `lastFailure` é a falha da última chamada (`null` = deu certo).
 */
export function marketplaceConnectionState(input: {
  hasCredential: boolean; lastFailure: MarketplaceFailureKind | null; realJourneyAt: Date | null; simulated: boolean;
}): MarketplaceConnectionState {
  if (!input.hasCredential) return 'CONNECTION_REQUIRED';
  if (input.lastFailure === 'rejected') return 'FAILED';
  if (input.lastFailure !== null) return 'DEGRADED';
  return input.realJourneyAt !== null && !input.simulated ? 'OPERATIONAL' : 'CONNECTED';
}
