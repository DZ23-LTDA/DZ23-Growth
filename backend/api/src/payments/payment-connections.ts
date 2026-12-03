/**
 * F3-E1: liga as conexões cifradas da empresa (`integration_connections`) às fábricas dos adaptadores
 * de cobrança. Só a conexão `connected` vale; a que não decifra ou tem campo faltando conta como
 * ausente (o roteador responde "Pronto, aguardando credencial").
 *
 *   pix(scope)           → PixBcbConnectionConfig (fábrica createPixProvider, E2)
 *   partner(scope)       → PartnerConnectionCredential (fábrica createPartnerPaymentProvider, E3)
 *   stripeAccount(scope) → acct_… da conta conectada (fábrica createStripeCardLinkAdapter, E4)
 *
 * As mesmas funções servem a saúde das integrações (F1: `pixConnection`, `partnerConnection`,
 * `stripeConnectedAccount` das dependências do registro de saúde).
 */
import {
  PIX_RECEIVER_ACCOUNT_KINDS,
  STRIPE_CONNECTED_ACCOUNT_PATTERN,
  decodeCertificatePfx,
} from '../integration-connections/payment-provider-credentials.js';

import type { IntegrationProviderId, IntegrationRuntimeCredentialSet, IntegrationScope } from '../integration-connections/integration-connection.types.js';
import type { PartnerConnectionCredential } from './partner/index.js';
import type { PixBcbConnectionConfig, PixReceiverAccount } from './pix-bcb/pix-bcb.types.js';

export interface PaymentConnections {
  pix(scope: IntegrationScope): Promise<PixBcbConnectionConfig | null>;
  partner(scope: IntegrationScope): Promise<PartnerConnectionCredential | undefined>;
  stripeAccount(scope: IntegrationScope): Promise<string | undefined>;
}

export interface PaymentCredentialSource {
  resolveRuntimeCredentialSet(scope: IntegrationScope, providerId: IntegrationProviderId): Promise<IntegrationRuntimeCredentialSet | undefined>;
}

export function pixConnectionFromCredentials(set: IntegrationRuntimeCredentialSet): PixBcbConnectionConfig | null {
  const c = set.credentials;
  if (!set.baseUrl || !c.clientId || !c.clientSecret || !c.certificatePfxBase64 || !c.pixKey || !c.merchantName || !c.merchantCity) return null;
  let certificatePfx: Buffer;
  try {
    certificatePfx = decodeCertificatePfx(c.certificatePfxBase64);
  } catch {
    return null;
  }
  let receiverAccount: PixReceiverAccount | undefined;
  if (c.receiverConta && (PIX_RECEIVER_ACCOUNT_KINDS as readonly string[]).includes(c.receiverTipoConta ?? '')) {
    receiverAccount = { conta: c.receiverConta, tipoConta: c.receiverTipoConta as PixReceiverAccount['tipoConta'], ...(c.receiverAgencia ? { agencia: c.receiverAgencia } : {}) };
  }
  return {
    baseUrl: set.baseUrl,
    ...(c.tokenUrl ? { tokenUrl: c.tokenUrl } : {}),
    clientId: c.clientId,
    clientSecret: c.clientSecret,
    certificatePfx,
    certificatePassphrase: c.certificatePassphrase ?? null,
    pixKey: c.pixKey,
    merchantName: c.merchantName,
    merchantCity: c.merchantCity,
    ...(receiverAccount ? { receiverAccount } : {}),
  };
}

export function integrationPaymentConnections(source: PaymentCredentialSource): PaymentConnections {
  const read = async (scope: IntegrationScope, providerId: IntegrationProviderId) => {
    try {
      return await source.resolveRuntimeCredentialSet({ tenantId: scope.tenantId, companyId: scope.companyId }, providerId);
    } catch {
      return undefined;
    }
  };
  return {
    async pix(scope) {
      const set = await read(scope, 'pix_bcb');
      return set ? pixConnectionFromCredentials(set) : null;
    },
    async partner(scope) {
      const set = await read(scope, 'parceiro_asaas');
      const apiKey = set?.credentials.apiKey;
      if (!apiKey) return undefined;
      return { apiKey, ...(set.credentials.webhookToken ? { webhookToken: set.credentials.webhookToken } : {}) };
    },
    async stripeAccount(scope) {
      const set = await read(scope, 'stripe_connect');
      const accountId = set?.credentials.accountId;
      return accountId && STRIPE_CONNECTED_ACCOUNT_PATTERN.test(accountId) ? accountId : undefined;
    },
  };
}

/** Nenhuma conexão (app de teste sem integrações). */
export const NO_PAYMENT_CONNECTIONS: PaymentConnections = Object.freeze({
  pix: async () => null,
  partner: async () => undefined,
  stripeAccount: async () => undefined,
});
