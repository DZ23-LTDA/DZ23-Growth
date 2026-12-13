/**
 * F3-E3: porta do parceiro regulado (DEC-57). Estende a porta comum de pagamento (A2/E2) com o que
 * só o parceiro faz: pagar boleto, mandar Pix (pagamentos em lote da E8) e listar boletos do DDA (D6).
 *
 * - `paymentId` (uuid do DZ23) é a chave de idempotência no parceiro: repetir não cria outro pagamento.
 * - `providerPaymentId` volta com o recurso no prefixo (`bill:<id>` ou `transfer:<id>`), para que
 *   `cancelPayment` e os eventos `payment.*` do webhook apontem o mesmo recurso sem consulta extra.
 * - Valores em centavos inteiros; datas `AAAA-MM-DD`.
 */

import type { PaymentProvider } from '../payment-provider.port.js';

export type PartnerPaymentStatus = 'agendado' | 'pago' | 'falhou';

export interface PartnerPaymentResult {
  providerPaymentId: string;
  status: PartnerPaymentStatus;
}

/** F3-FIX3: o estado atual de um pagamento já criado, consultado pelo id do parceiro (só leitura). */
export interface PartnerPaymentLookup extends PartnerPaymentResult {
  /** Dia em que o dinheiro saiu (AAAA-MM-DD), quando o parceiro informa e o status é 'pago'. */
  paidOn?: string;
}

export interface PartnerDdaBoleto {
  providerBoletoId: string;
  beneficiaryName: string;
  beneficiaryDocument: string;
  amountCents: number;
  dueDate: string;
  linhaDigitavel: string;
}

/**
 * F3-FIX6: o que o DZ23 sabe da tentativa, para o parceiro não depender de varrer o histórico inteiro antes de
 * pagar. `firstAttempt: true` SÓ quando a trava do item (compare-and-set no banco) saiu de 'pendente' sem nenhuma
 * tentativa anterior: nenhum POST com este `paymentId` pode ter chegado ao parceiro, então não há o que procurar.
 * Ausente ou `false` = repetição: o adaptador procura o pagamento antes de criar e falha fechado se não conseguir
 * concluir. `createdOn` (AAAA-MM-DD): dia em que o item nasceu; nada deste item existe no parceiro antes dele.
 */
export interface PartnerPaymentAttempt {
  firstAttempt?: boolean;
  createdOn?: string;
  /** F4-H5 (F3 B1): fuso de negócio da empresa (IANA) para o "hoje" (pagamento imediato × agendado); ausente → America/Sao_Paulo. */
  timeZone?: string;
}

export interface PartnerPaymentProvider extends PaymentProvider {
  /** `supports` inclui 'boleto_pix' e, se houver, 'pix'. */
  payBoleto(input: { paymentId: string; linhaDigitavel: string; amountCents: number; scheduledFor: string; description: string } & PartnerPaymentAttempt): Promise<PartnerPaymentResult>;
  payPix(input: { paymentId: string; pixKey: string; amountCents: number; scheduledFor: string; description: string } & PartnerPaymentAttempt): Promise<PartnerPaymentResult>;
  cancelPayment(providerPaymentId: string): Promise<void>;
  listDdaBoletos(input: { since: string }): Promise<PartnerDdaBoleto[]>;
  /**
   * F3-FIX3 (E8): consulta SÓ LEITURA do pagamento pelo id do parceiro (`bill:<id>`/`transfer:<id>`). A
   * reconsulta dos itens agendados usa isto — nunca `payBoleto`/`payPix`, que criariam o pagamento se a busca
   * não o achasse. Opcional: parceiro sem consulta por id → a rotina não reconsulta.
   */
  getPayment?(providerPaymentId: string): Promise<PartnerPaymentLookup>;
}

/**
 * Fonte dos boletos do DDA. O Asaas não expõe DDA na API (K1, fonte F10): sem fonte, o adaptador
 * responde PAYMENT_PROVIDER_NOT_CONFIGURED. No modo simulador a fonte é o simulador local; a fonte
 * real (Super DDA do Polp, K1 F34) entra atrás desta mesma interface.
 */
export interface PartnerDdaSource {
  list(input: { since: string; signal?: AbortSignal }): Promise<PartnerDdaBoleto[]>;
}
