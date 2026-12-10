import { detectPixKey } from '../../../shared/src/pix.js';
import { fetchPinnedPublicUrl } from '../security/public-network-fetch.js';
import { IntegrationConnectionError, normalizeIntegrationProviderError } from './integration-connection.errors.js';

import type { IntegrationCredentialSetValidator } from './integration-connection.types.js';

/**
 * F3-E1: credenciais POR EMPRESA dos provedores de cobrança, cifradas em `integration_connections`
 * (Rulings E2/E3/E4 do ledger da F3). Só formato e coerência; nenhum segredo sai em mensagem.
 *
 *   pix_bcb         raiz da API do PSP (baseUrl, https), clientId, clientSecret, certificatePfxBase64
 *                   (PFX/P12 do PSP em base64), pixKey (chave DICT), merchantName, merchantCity;
 *                   opcionais certificatePassphrase, tokenUrl (só na mesma origem: Ruling FIX1),
 *                   receiverConta/receiverAgencia/receiverTipoConta (cobrança do Pix Automático).
 *                   Sem chamada de rede: o token do PSP exige mTLS; a prova é a verificação de saúde (F1).
 *   parceiro_asaas  apiKey da subconta (+ webhookToken opcional). Conferida no GET /v3/finance/balance
 *                   (sem custo, sem dado de cliente; a resposta não é lida).
 *   stripe_connect  accountId (acct_…) da conta conectada da empresa. O provedor `stripe` continua da
 *                   plataforma (chave do DZ23 no ambiente); aqui fica só a conta, que não é segredo.
 */
export const PIX_BCB_CREDENTIAL_FIELDS = ['clientId', 'clientSecret', 'certificatePfxBase64', 'pixKey', 'merchantName', 'merchantCity'] as const;
export const PIX_BCB_OPTIONAL_FIELDS = ['certificatePassphrase', 'tokenUrl', 'receiverConta', 'receiverAgencia', 'receiverTipoConta'] as const;
export const PIX_RECEIVER_ACCOUNT_KINDS = ['CORRENTE', 'POUPANCA', 'PAGAMENTO'] as const;
export const ASAAS_CREDENTIAL_FIELDS = ['apiKey'] as const;
export const ASAAS_OPTIONAL_FIELDS = ['webhookToken'] as const;
export const STRIPE_CONNECT_CREDENTIAL_FIELDS = ['accountId'] as const;
export const ASAAS_CONNECTION_BASE_URL = 'https://api.asaas.com';
export const STRIPE_CONNECTED_ACCOUNT_PATTERN = /^acct_[A-Za-z0-9]{6,100}$/u;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u;
const DIGITS = /^\d{1,20}$/u;

function invalid(field: string): IntegrationConnectionError {
  return new IntegrationConnectionError('INTEGRATION_CREDENTIAL_SET_INVALID', `Integration credential field "${field}" is invalid.`, 400);
}

/** PFX em base64 decodificado (sem validar a estrutura ASN.1: o PSP confere no aperto de mão). */
export function decodeCertificatePfx(value: string): Buffer {
  const compact = value.replace(/\s+/gu, '');
  if (compact.length < 24 || compact.length % 4 !== 0 || !BASE64.test(compact)) throw invalid('certificatePfxBase64');
  return Buffer.from(compact, 'base64');
}

export const validatePixBcbCredentials: IntegrationCredentialSetValidator = async (context) => {
  const credentials = context.credentials;
  if (!context.baseUrl) throw new IntegrationConnectionError('INTEGRATION_BASE_URL_REQUIRED', 'A base URL is required for this provider.', 400);
  const base = new URL(context.baseUrl);
  if (base.protocol !== 'https:') throw invalid('baseUrl');
  decodeCertificatePfx(credentials.certificatePfxBase64 ?? '');
  if (!detectPixKey(credentials.pixKey ?? '')) throw invalid('pixKey');
  for (const field of ['clientId', 'clientSecret', 'merchantName', 'merchantCity'] as const) {
    if (!credentials[field] || credentials[field]!.length > 500) throw invalid(field);
  }
  if (credentials.tokenUrl !== undefined) {
    let tokenUrl: URL;
    try {
      tokenUrl = new URL(credentials.tokenUrl);
    } catch {
      throw invalid('tokenUrl');
    }
    if (tokenUrl.protocol !== 'https:' || tokenUrl.origin !== base.origin) throw invalid('tokenUrl');
  }
  const hasAccount = credentials.receiverConta !== undefined || credentials.receiverTipoConta !== undefined || credentials.receiverAgencia !== undefined;
  if (hasAccount) {
    if (!DIGITS.test(credentials.receiverConta ?? '')) throw invalid('receiverConta');
    if (!(PIX_RECEIVER_ACCOUNT_KINDS as readonly string[]).includes(credentials.receiverTipoConta ?? '')) throw invalid('receiverTipoConta');
    if (credentials.receiverAgencia !== undefined && !DIGITS.test(credentials.receiverAgencia)) throw invalid('receiverAgencia');
  }
  return { accountLabel: `Pix ${new URL(context.baseUrl).hostname}` };
};

export function asaasCredentialValidator(options: { fetch?: typeof fetch; timeoutMs: number }): IntegrationCredentialSetValidator {
  return async (context) => {
    const apiKey = context.credentials.apiKey ?? '';
    if (apiKey.length < 8 || apiKey.length > 500) throw invalid('apiKey');
    const webhookToken = context.credentials.webhookToken;
    if (webhookToken !== undefined && (webhookToken.length < 8 || webhookToken.length > 500)) throw invalid('webhookToken');
    const base = (context.baseUrl ?? ASAAS_CONNECTION_BASE_URL).replace(/\/+$/u, '').replace(/\/v3$/u, '');
    if (new URL(base).protocol !== 'https:') throw invalid('baseUrl');
    const timeout = AbortSignal.timeout(options.timeoutMs);
    let response: Response;
    try {
      response = await fetchPinnedPublicUrl(new URL(`${base}/v3/finance/balance`), {
        method: 'GET',
        headers: { access_token: apiKey, accept: 'application/json', 'user-agent': 'DZ23/1.0 (cobranca)' },
        signal: AbortSignal.any([context.signal, timeout]),
        redirect: 'error',
      }, options.fetch);
    } catch (error) {
      throw normalizeIntegrationProviderError(error, timeout.aborted);
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401) throw new IntegrationConnectionError('INTEGRATION_CREDENTIAL_REJECTED', 'Integration provider rejected the credential.', 400);
    if (response.status === 403) throw new IntegrationConnectionError('INTEGRATION_PROVIDER_PERMISSION_DENIED', 'Integration credential does not have the required permission.', 400);
    if (response.status >= 500) throw new IntegrationConnectionError('INTEGRATION_PROVIDER_UNAVAILABLE', 'Integration provider is temporarily unavailable.', 502);
    if (!response.ok) throw new IntegrationConnectionError('INTEGRATION_PROVIDER_REQUEST_REJECTED', 'Integration provider rejected the validation request.', 400);
    return { accountLabel: 'Asaas (subconta)' };
  };
}

export const validateStripeConnectCredentials: IntegrationCredentialSetValidator = async (context) => {
  const accountId = context.credentials.accountId ?? '';
  if (!STRIPE_CONNECTED_ACCOUNT_PATTERN.test(accountId)) throw invalid('accountId');
  return { accountLabel: `Stripe ${accountId.slice(0, 9)}…` };
};
