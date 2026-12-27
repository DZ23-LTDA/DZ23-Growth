/**
 * F3-A2: porta comum de pagamento (conteúdo do bloco "porta comum de pagamento" da Tarefa E2).
 * Só tipos e a classe de erro, sem lógica: E1, E2, E3, E4, E5, E6 e E8 implementam ou consomem.
 *
 * Valores em centavos inteiros; datas `AAAA-MM-DD`; instantes ISO 8601. `chargeId` (uuid do DZ23)
 * é a chave de idempotência no provedor.
 */

import type { ChargeTerms } from '../../../shared/src/finance.js';
import type { ProviderHealth } from '../integrations/provider-health.types.js';

export type ChargeKind = 'boleto_pix' | 'pix' | 'pix_automatico' | 'cartao_link';
export type PaymentProviderId = 'simulador' | 'pix_bcb' | 'stripe' | `parceiro_${string}`;

export interface ChargePayer {
  name: string;
  document: { kind: 'cpf' | 'cnpj'; value: string } | null;
  email: string | null;
  phone: string | null;
  address: { street: string; number: string; district: string; city: string; uf: string; cep: string } | null;
}

export interface CreateChargeInput {
  chargeId: string;
  kind: ChargeKind;
  amountCents: number;
  dueDate: string | null;
  expiresInSeconds?: number;
  /**
   * Instante ISO em que o link deixa de valer, fixado por quem chama (a E1 grava na cobrança e repete igual):
   * deixa o corpo idêntico em toda nova tentativa com a mesma chave de idempotência. Tem precedência sobre
   * `expiresInSeconds` (hoje só o cartão usa).
   */
  expiresAt?: string;
  payer: ChargePayer;
  description: string;
  terms: ChargeTerms;
  maxInstallments?: number;
  mandateId?: string;
  /** F4-H5 (F3 B1): fuso de negócio da empresa (IANA) para o "hoje" do provedor (Pix sem vencimento); ausente → America/Sao_Paulo. */
  timeZone?: string;
}

export interface ProviderCharge {
  providerChargeId: string;
  status: 'ativa' | 'paga' | 'cancelada' | 'expirada';
  /** A nossa referência (`chargeId`), quando o provedor a devolve. Vem de fora: quem usa confere. */
  reference?: string;
  /** Valor da cobrança no provedor, quando ele informa. Quem chama confere com o que pediu. */
  amountCents?: number;
  txid?: string;
  pixCopiaECola?: string;
  linhaDigitavel?: string;
  barcode?: string;
  checkoutUrl?: string;
  expiresAt?: string;
  paidAt?: string;
  paidCents?: number;
  /**
   * F3-TARIFA: valor LÍQUIDO que o provedor creditou ao recebedor (bruto − tarifa dele), só quando ele informa (Asaas
   * `netValue`). Ausente = o provedor não informa a tarifa (ela só aparece no extrato). Centavos inteiros.
   */
  netCents?: number;
  endToEndId?: string;
}

export type PaymentWebhookEvent =
  /**
   * `netCents` (F3-TARIFA): líquido informado no próprio aviso; com reconsulta vale o da reconsulta (`ProviderCharge.netCents`).
   * `reference` (nos avisos de cobrança): a nossa referência, só em formato de uuid. Serve para achar a cobrança que ninguém conhece pelo id do provedor;
   * o que é achado assim nunca dá baixa sozinho.
   */
  | { eventId: string; type: 'charge.paid'; providerChargeId: string; reference?: string; paidCents: number; paidAt: string; endToEndId?: string; netCents?: number }
  /**
   * `chargeId`: id do DZ23 quando o provedor o devolve (metadata); a E5 casa por ele antes do `providerChargeId`.
   * `providerFeeRefundedCents` (F3-TARIFA, só em `charge.refunded`): tarifa que o provedor DEVOLVEU junto com o estorno, quando
   * ele informa; ausente = a tarifa fica com o provedor (o DZ23 mantém a tarifa e registra na trilha).
   * F3-FIX10: HOJE NENHUM ADAPTADOR PREENCHE este campo (o Asaas não manda a tarifa devolvida no aviso de estorno; o
   * simulador também não). O ramo da devolução existe e é testado com o evento montado à mão (tests/f3-tarifa.test.ts,
   * "estorno do pagamento"); quando um provedor passar a informar, basta o adaptador preencher — nada muda no serviço.
   */
  | { eventId: string; type: 'charge.cancelled' | 'charge.expired' | 'charge.refunded'; providerChargeId: string; reference?: string; chargeId?: string; occurredAt: string;
    providerFeeRefundedCents?: number }
  | { eventId: string; type: 'mandate.authorized' | 'mandate.rejected' | 'mandate.cancelled'; providerMandateId: string; occurredAt: string }
  | { eventId: string; type: 'payment.executed' | 'payment.failed'; providerPaymentId: string; occurredAt: string; failureReason?: string };

export interface PaymentProvider {
  readonly id: PaymentProviderId;
  readonly supports: readonly ChargeKind[];
  /** `chargeId` é a chave de idempotência no provedor. */
  createCharge(input: CreateChargeInput): Promise<ProviderCharge>;
  getCharge(providerChargeId: string): Promise<ProviderCharge>;
  /** Procura pela nossa referência (`chargeId`), sem criar. `null`: o provedor respondeu que não existe. Sem o método: ele não sabe procurar, e então
   * `createCharge` tem de garantir pela chave de idempotência que repetir o pedido devolve a mesma cobrança (é o caso do Stripe). */
  findCharge?(chargeId: string): Promise<ProviderCharge | null>;
  /** Todas as que têm a nossa referência, menos as apagadas. Só existe em quem aceita duas cobranças com a mesma referência. */
  findCharges?(chargeId: string): Promise<ProviderCharge[]>;
  cancelCharge(providerChargeId: string): Promise<void>;
  /** Inválido → `PaymentProviderError('PAYMENT_WEBHOOK_SIGNATURE_INVALID', 400)`. */
  verifyWebhook(rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): PaymentWebhookEvent[];
  healthCheck(): Promise<ProviderHealth>;
}

/** Só `pix_bcb` (e o parceiro, se a K1 disser que tem). */
export interface PixAutomaticoProvider {
  createMandate(input: {
    mandateId: string;
    contractRef: string;
    payer: ChargePayer;
    frequency: 'mensal' | 'semanal' | 'trimestral' | 'semestral' | 'anual';
    startDate: string;
    endDate: string | null;
    fixedAmountCents: number | null;
    maxAmountCents: number | null;
  }): Promise<{ providerMandateId: string; authorizationPayload: string /* BR Code ou link */ }>;
  cancelMandate(providerMandateId: string): Promise<void>;
  /** F4-H5 (F3 B1): 	imeZone = fuso da empresa para a janela de dias até o vencimento (ausente → America/Sao_Paulo). */
  scheduleMandateCharge(input: { chargeId: string; providerMandateId: string; dueDate: string; amountCents: number; timeZone?: string }): Promise<ProviderCharge>;
}

export type PaymentProviderErrorCode =
  | 'PAYMENT_PROVIDER_NOT_CONFIGURED'
  | 'PAYMENT_PROVIDER_AUTH'
  | 'PAYMENT_PROVIDER_TIMEOUT'
  | 'PAYMENT_PROVIDER_UNAVAILABLE'
  | 'PAYMENT_PROVIDER_REJECTED'
  | 'PAYMENT_PROVIDER_INVALID_RESPONSE'
  | 'PAYMENT_WEBHOOK_SIGNATURE_INVALID'
  /** O provedor tem um pagamento divergente do aprovado e o cancelamento não foi confirmado: precisa de humano. */
  | 'PAYMENT_CANCEL_UNCONFIRMED'
  | 'PIX_AUTOMATICO_WINDOW';

export class PaymentProviderError extends Error {
  readonly providerMessage?: string;

  constructor(
    readonly code: PaymentProviderErrorCode,
    readonly statusCode: number,
    message?: string,
    providerMessage?: string,
  ) {
    super(message ?? code);
    this.name = 'PaymentProviderError';
    if (providerMessage !== undefined) this.providerMessage = providerMessage;
  }
}
