/**
 * F3-E3: parceiro regulado de cobrança e pagamentos (K1 → Asaas, API v3). A escolha vem do ambiente:
 *   PAYMENT_BOLETO_PROVIDER (boleto híbrido e Pix do parceiro, E1) e PAYMENT_BATCH_PROVIDER (pagamento de
 *   boleto e Pix em lote, E8), cada um `none | simulador | asaas`:
 *   none      → sem parceiro (padrão): "Pronto, aguardando credencial"; a API responde 503;
 *   simulador → simulador local no mesmo contrato HTTP (scripts/simuladores/parceiro-simulador.ts), só
 *               loopback e nunca em produção; o DDA vem do próprio simulador;
 *   asaas     → API real (só https). A chave de API é **da subconta da empresa** (conexão cifrada em
 *               `integration_connections`, provedor `parceiro_asaas`); sem ela não há parceiro (503).
 *               DDA: o Asaas não tem DDA na API (K1) → PAYMENT_PROVIDER_NOT_CONFIGURED até a fonte do Polp.
 */
import { PaymentProviderError } from '../payment-provider.port.js';
import { ASAAS_DEFAULT_BASE_URL, AsaasAdapter } from './asaas.adapter.js';

import type { PartnerDdaBoleto, PartnerDdaSource, PartnerPaymentProvider } from './partner.port.js';

export * from './partner.port.js';
export * from './asaas.adapter.js';

export const PARTNER_ID = 'asaas';
export const PARTNER_SIMULATOR_DEFAULT_URL = 'http://127.0.0.1:4640';
/** Credenciais SINTÉTICAS do simulador local: não são segredo; só valem em loopback e fora de produção. */
export const PARTNER_SIMULATOR_DEFAULT_API_KEY = 'dz23-simulador-parceiro';
export const PARTNER_SIMULATOR_DEFAULT_WEBHOOK_TOKEN = 'dz23-simulador-webhook';
/** Caminho do simulador que entrega o DDA no formato da porta (o Asaas não tem DDA na API). */
export const PARTNER_SIMULATOR_DDA_PATH = '/__sim/dda/boletos';

export type PartnerProviderSetting = 'none' | 'simulador' | 'asaas';

/** Nomes do ambiente (entram em config/env.ts pela junção); só os campos lidos aqui. */
export interface PartnerEnv {
  PAYMENT_BOLETO_PROVIDER: PartnerProviderSetting;
  PAYMENT_BATCH_PROVIDER?: PartnerProviderSetting;
  PARTNER_API_BASE_URL?: string;
  PARTNER_SIMULATOR_URL?: string;
  PARTNER_WEBHOOK_SECRET?: string;
}

/** Credencial por empresa, lida da conexão cifrada (`parceiro_asaas`). */
export interface PartnerConnectionCredential {
  apiKey: string;
  webhookToken?: string;
}

function isRealSecret(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0 && !/placeholder|replace-with/iu.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parceiro para uma empresa. `purpose` escolhe a variável: 'boleto' (cobrança, E1) ou 'batch' (lotes, E8).
 * Devolve `null` quando não há parceiro configurado — o chamador responde 503 "aguardando credencial".
 */
export function createPartnerPaymentProvider(
  env: PartnerEnv,
  connection?: PartnerConnectionCredential,
  purpose: 'boleto' | 'batch' = 'boleto',
): PartnerPaymentProvider | null {
  const setting = purpose === 'batch' ? env.PAYMENT_BATCH_PROVIDER ?? 'none' : env.PAYMENT_BOLETO_PROVIDER;
  if (setting === 'none') return null;
  if (setting === 'simulador') {
    const baseUrl = env.PARTNER_SIMULATOR_URL ?? PARTNER_SIMULATOR_DEFAULT_URL;
    const apiKey = connection?.apiKey || PARTNER_SIMULATOR_DEFAULT_API_KEY;
    return new AsaasAdapter({
      baseUrl,
      network: 'loopback',
      apiKey,
      webhookToken: connection?.webhookToken || env.PARTNER_WEBHOOK_SECRET || PARTNER_SIMULATOR_DEFAULT_WEBHOOK_TOKEN,
      dda: new SimulatorDdaSource({ baseUrl, apiKey }),
    });
  }
  const apiKey = connection?.apiKey;
  if (!isRealSecret(apiKey)) return null;
  const companyToken = connection?.webhookToken;
  return new AsaasAdapter({
    baseUrl: env.PARTNER_API_BASE_URL ?? ASAAS_DEFAULT_BASE_URL,
    network: 'public',
    apiKey,
    webhookToken: isRealSecret(companyToken) ? companyToken : isRealSecret(env.PARTNER_WEBHOOK_SECRET) ? env.PARTNER_WEBHOOK_SECRET : '',
  });
}

/**
 * Estado honesto para o cartão "Parceiro de cobrança" da tela de integrações (F1 lê): `real` quando o
 * parceiro está ligado na plataforma com o token do webhook (a chave de cada empresa fica na conexão).
 */
export type PartnerIntegrationStatus = {
  id: 'parceiro-cobranca';
  provider: PartnerProviderSetting;
  partner: typeof PARTNER_ID;
  mode: 'real' | 'simulador' | 'sem_credencial';
};

export function partnerIntegrationStatus(env: Pick<PartnerEnv, 'PAYMENT_BOLETO_PROVIDER'> & Partial<Pick<PartnerEnv, 'PARTNER_WEBHOOK_SECRET'>>): PartnerIntegrationStatus {
  const mode = env.PAYMENT_BOLETO_PROVIDER === 'asaas'
    ? (isRealSecret(env.PARTNER_WEBHOOK_SECRET) ? 'real' : 'sem_credencial')
    : env.PAYMENT_BOLETO_PROVIDER === 'simulador' ? 'simulador' : 'sem_credencial';
  return { id: 'parceiro-cobranca', provider: env.PAYMENT_BOLETO_PROVIDER, partner: PARTNER_ID, mode };
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

/**
 * Fonte de DDA do simulador local (formato da porta, não do Asaas — o Asaas não tem DDA na API).
 * Só loopback. Linha digitável inválida passa adiante: quem lança (D6) mostra o aviso e não lança.
 */
export class SimulatorDdaSource implements PartnerDdaSource {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: { baseUrl: string; apiKey: string; fetch?: typeof fetch }) {
    const base = new URL(options.baseUrl);
    const hostname = base.hostname.replace(/^\[|\]$/gu, '');
    if (!['localhost', '127.0.0.1', '::1'].includes(hostname)) throw new Error('PARTNER_SIMULATOR_REQUIRES_LOOPBACK');
    this.baseUrl = base.toString().replace(/\/+$/u, '');
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  async list(input: { since: string; signal?: AbortSignal }): Promise<PartnerDdaBoleto[]> {
    const url = new URL(`${this.baseUrl}${PARTNER_SIMULATOR_DDA_PATH}`);
    url.searchParams.set('since', input.since);
    const response = await this.fetchImpl(url, {
      headers: { access_token: this.apiKey, accept: 'application/json' },
      redirect: 'error',
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (response.status === 401) throw new PaymentProviderError('PAYMENT_PROVIDER_AUTH', 502, 'O simulador recusou a chave.');
    if (!response.ok) throw new PaymentProviderError('PAYMENT_PROVIDER_UNAVAILABLE', 503, 'O simulador do DDA não respondeu.');
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body) || !Array.isArray(body.data)) throw new PaymentProviderError('PAYMENT_PROVIDER_INVALID_RESPONSE', 502, 'DDA em formato inesperado.');
    return body.data.map((item) => {
      if (!isRecord(item)
        || typeof item.providerBoletoId !== 'string'
        || typeof item.beneficiaryName !== 'string'
        || typeof item.beneficiaryDocument !== 'string'
        || typeof item.amountCents !== 'number' || !Number.isSafeInteger(item.amountCents) || item.amountCents < 0
        || typeof item.dueDate !== 'string' || !DATE_PATTERN.test(item.dueDate)
        || typeof item.linhaDigitavel !== 'string') {
        throw new PaymentProviderError('PAYMENT_PROVIDER_INVALID_RESPONSE', 502, 'DDA em formato inesperado.');
      }
      return {
        providerBoletoId: item.providerBoletoId,
        beneficiaryName: item.beneficiaryName,
        beneficiaryDocument: item.beneficiaryDocument,
        amountCents: item.amountCents,
        dueDate: item.dueDate,
        linhaDigitavel: item.linhaDigitavel,
      };
    });
  }
}
