/**
 * F3-E6: rotina `pix-automatico-agendamento` do worker do financeiro (`worker:financeiro`), diária a
 * partir das 9h (horário de Brasília).
 *
 * Para cada mandato 'ativa' da empresa, as parcelas a receber abertas do contrato com vencimento entre
 * HOJE + 2 e HOJE + 10 dias (a janela do Pix Automático) viram UMA cobrança `pix_automatico` agendada no
 * PSP (`/v2/cobr`). O id da cobrança é `deterministicUuid('dz23:pix-auto:v1', [parcela])`: rodar duas vezes
 * (ou em duas instâncias) não duplica — o banco tem o id e o txid é derivado dele (o PUT do PSP é
 * idempotente pelo txid). Valor = o aberto da parcela.
 *
 *   - valor acima do teto do DZ23 (`maxAmountCents` do mandato) → não agenda e avisa ("O valor passou do
 *     limite autorizado pelo cliente");
 *   - parcela vencendo em até 1 dia sem agendamento → não agenda e avisa ("fora da janela — gere Pix ou
 *     boleto");
 *   - parcela que já tem outra cobrança viva (boleto, Pix) → não agenda (sem cobrar em dobro);
 *   - mandato cancelado, recusado ou expirado → não entra (a rotina só lê os ativos);
 *   - PSP recusou (definitivo) → cobrança 'falhou' + aviso; PSP sem resposta → a cobrança fica 'criando'
 *     e a próxima rodada PERGUNTA pela referência (R-F7-89): existe lá → grava; não existe → repete o MESMO
 *     pedido (mesmo txid); sem resposta → continua em dúvida, e nenhuma recusa vira 'falhou'. Se a parcela
 *     mudou, a antiga é cancelada (lá também, se existir) e a nova sai com o valor de agora. A dúvida de
 *     parcela encerrada, fora da janela ou sem mandato também é conferida (`settleStalled`).
 *     Avisos: um por parcela e motivo (`fin_pix_mandate_notices`), com trilha.
 *
 * Provedor pelo atalho emprestado do roteador (`router.pixAutomatico`, FIX2: cada chamada libera o agente
 * mTLS no `finally`). Dados pelo papel dz23_app (DATABASE_URL, RLS da empresa da rodada); nenhum
 * privilégio novo para dz23_scheduler. Trilha como sistema (`sistema:pix-automatico`) na transação de cada
 * mudança. A baixa da cobrança paga é da E5 (o webhook acha a cobrança por `pix_bcb` + txid).
 *
 * Junção (`scheduler/finance-jobs.ts`):
 *   import { pixAutomaticoFinanceJob } from '../payments/mandates/mandate-charges.job.js';
 *   export const FINANCE_JOBS: readonly FinanceJob[] = [openFinanceSyncFinanceJob, pixAutomaticoFinanceJob];
 */
import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { businessToday } from '../../../../shared/src/finance.js';
import { buildTxid } from '../../../../shared/src/pix.js';
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import {
  DrizzleIntegrationAuditRecorder,
  DrizzleIntegrationConnectionRepository,
  IntegrationConnectionService,
  IntegrationCredentialCrypto,
  IntegrationProviderRegistry,
} from '../../integration-connections/index.js';
import { DrizzleChargesRepository } from '../charges/charges.repository.js';
import { chargePublicToken, chargeTokenHash } from '../charges/public-charge.js';
import { integrationPaymentConnections } from '../payment-connections.js';
import { PaymentProviderError } from '../payment-provider.port.js';
import { createPaymentProviderRouter } from '../payment-router.js';
import { DrizzlePixMandatesRepository } from './mandates.repository.js';
import { PIX_MANDATE_PROVIDER, PIX_MANDATE_SYSTEM_ACTOR } from './mandates.service.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { ChargePatch, ChargeRecord, ChargesRepository, ChargeStatus } from '../charges/charges.repository.js';
import type { PixAutomaticoProvider, ProviderCharge } from '../payment-provider.port.js';
import type { PaymentProviderRouter, PaymentRouterEnv } from '../payment-router.js';
import type { MandateInstallment, PixMandateNoticeCode, PixMandateRecord, PixMandatesRepository } from './mandates.repository.js';
import type { SystemAudit } from './mandates.service.js';

export const PIX_AUTOMATICO_JOB = 'pix-automatico-agendamento';
export const PIX_AUTOMATICO_EVERY_MS = 24 * 60 * 60 * 1000;
export const PIX_AUTOMATICO_NOT_BEFORE_HOUR = 9;
/** Janela do Pix Automático (dias corridos antes do vencimento), igual ao adaptador (E2). */
export const PIX_AUTOMATICO_WINDOW_MIN_DAYS = 2;
export const PIX_AUTOMATICO_WINDOW_MAX_DAYS = 10;
const STALE_MS = 2 * 60_000;
/** Tentativas paradas conferidas por empresa e rodada (o resto fica para a próxima). */
const STALLED_BATCH = 200;
const DEFINITIVE_CODES = new Set(['PAYMENT_PROVIDER_REJECTED', 'PIX_AUTOMATICO_WINDOW']);
/**
 * F3-FIX6: credencial recusada ou conexão sem configuração NÃO é recusa do PSP — o pedido nem foi analisado. A
 * cobrança fica 'criando' (a próxima rodada repete o MESMO pedido, mesmo txid) com `failure_code` =
 * `PIX_AUTOMATICO_UNAVAILABLE_CODE` e mensagem honesta. Se a parcela sair da janela assim, ela ganha o aviso
 * "fora da janela" (não fica sem cobrança e sem aviso).
 */
const UNAVAILABLE_CODES = new Set(['PAYMENT_PROVIDER_AUTH', 'PAYMENT_PROVIDER_NOT_CONFIGURED']);
export const PIX_AUTOMATICO_UNAVAILABLE_CODE = 'PSP_INDISPONIVEL';
const NO_TERMS = Object.freeze({ fineBp: 0, interestMonthlyBp: 0, discountCents: 0, discountUntil: null, graceDays: 0 });

export const PIX_AUTOMATICO_MESSAGES = {
  overLimit: (limit: number) => `O valor passou do limite autorizado pelo cliente (${formatCents(limit)}): esta parcela não foi agendada no Pix Automático. Gere Pix ou boleto, ou peça nova autorização.`,
  outOfWindow: 'Fora da janela do Pix Automático (de 10 a 2 dias antes do vencimento) e sem agendamento: gere Pix ou boleto para esta parcela.',
  rejected: (message: string) => `O PSP recusou o agendamento do Pix Automático: ${message}`.slice(0, 500),
  unavailable: 'A conexão com o PSP do Pix Automático não está funcionando (chave de acesso recusada ou conexão sem configuração): nada foi agendado ainda. '
    + 'O DZ23 tenta de novo na próxima rodada. Confira a conexão em Configurações > Integrações.',
} as const;

/** A cobrança vale como agendada, menos a que só falhou na conexão com o PSP (nunca chegou lá). */
function neverReachedPsp(charge: ChargeRecord | null): ChargeRecord | null {
  return charge && charge.status === 'criando' && charge.failureCode === PIX_AUTOMATICO_UNAVAILABLE_CODE ? null : charge;
}

function formatCents(cents: number): string {
  return `R$ ${(cents / 100).toFixed(2).replace('.', ',')}`;
}

export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/**
 * Id da cobrança agendada de uma parcela (o mesmo em toda rodada). F3-FIX4 (6.3): `generation` > 0 é a nova
 * tentativa depois de uma cobrança CANCELADA ou EXPIRADA da mesma parcela (a 0 mantém o id de antes).
 */
export function mandateChargeId(installmentId: string, generation = 0): string {
  return generation === 0
    ? deterministicUuid('dz23:pix-auto:v1', [installmentId.toLowerCase()])
    : deterministicUuid('dz23:pix-auto:v1', [installmentId.toLowerCase(), String(generation)]);
}

/** Teto de tentativas por parcela (cobranças canceladas/expiradas seguidas): acima disso a rodada para e conta falha. */
export const PIX_AUTOMATICO_MAX_GENERATIONS = 20;
const ENDED_STATUSES: ReadonlySet<ChargeStatus> = new Set<ChargeStatus>(['cancelada', 'expirada']);

export interface MandateChargesDeps<Tx = unknown> {
  mandates: PixMandatesRepository<Tx>;
  charges: ChargesRepository<Tx>;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  router: Pick<PaymentProviderRouter, 'pixAutomatico' | 'byId'>;
  /** Segredo do token público da cobrança (o mesmo da E1: JWT_SECRET). */
  tokenSecret: string;
  simulated: boolean;
  audit: SystemAudit;
  now: () => Date;
  /** F3-FUSO: fuso de negócio da empresa da rodada (o "hoje" da janela do Pix Automático); padrão America/Sao_Paulo. */
  timeZone?: string;
}

export type MandateChargesReport = { processed: number; failed: number; scheduled: number; notices: number };

export class MandateChargesScheduler<Tx = unknown> {
  constructor(private readonly deps: MandateChargesDeps<Tx>) {
    if (Buffer.byteLength(deps.tokenSecret, 'utf8') < 32) throw new Error('CHARGE_PUBLIC_TOKEN_SECRET_WEAK');
  }

  private tx<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.deps.transaction(scope, work);
  }

  async run(scope: FinanceScope, checkpoint: () => Promise<void> = async () => undefined): Promise<MandateChargesReport> {
    const report: MandateChargesReport = { processed: 0, failed: 0, scheduled: 0, notices: 0 };
    const mandates = await this.tx(scope, (tx) => this.deps.mandates.listActive(tx, scope));
    if (mandates.length === 0 && (await this.stalled(scope)).length === 0) return report;
    let automatico: PixAutomaticoProvider | null;
    try {
      automatico = await this.deps.router.pixAutomatico(scope);
    } catch (error) {
      // PSP desligado depois de autorizar: nada é agendado nesta rodada. F3-FIX7b (8): a parte de quem SAIU da
      // janela continua (antes a rodada voltava aqui): a cobrança que ficou 'criando' com PSP_INDISPONIVEL é
      // encerrada como 'falhou' e a parcela ganha o aviso "fora da janela" — nada fica preso esperando um PSP
      // que não vai voltar a tempo.
      if (!(error instanceof PaymentProviderError && error.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED')) throw error;
      automatico = null;
    }
    const today = businessToday(this.deps.now(), this.deps.timeZone);
    const seen = new Set<string>();
    if (automatico !== null) {
      const provider = automatico;
      for (const mandate of mandates) {
        await checkpoint();
        const due = await this.tx(scope, (tx) => this.deps.mandates.contractInstallments(tx, scope, mandate.contractId,
          addDays(today, PIX_AUTOMATICO_WINDOW_MIN_DAYS), addDays(today, PIX_AUTOMATICO_WINDOW_MAX_DAYS)));
        for (const installment of due) {
          seen.add(installment.installmentId.toLowerCase());
          try {
            await this.schedule(scope, mandate, installment, provider, report);
            report.processed += 1;
          } catch {
            report.failed += 1;
          }
        }
      }
    }
    // Antes dos avisos: a parcela que saiu da janela com a tentativa sem resposta só ganha o aviso se o PSP não a tiver.
    await this.settleStalled(scope, seen, addDays(today, PIX_AUTOMATICO_WINDOW_MIN_DAYS), automatico !== null, report, checkpoint);
    for (const mandate of mandates) {
      await checkpoint();
      const missed = await this.tx(scope, (tx) => this.deps.mandates.contractInstallments(tx, scope, mandate.contractId, today,
        addDays(today, PIX_AUTOMATICO_WINDOW_MIN_DAYS - 1)));
      for (const installment of missed) {
        try {
          // F3-FIX4 (6.3): cobrança cancelada/expirada não conta como "agendada" — a parcela ganha o aviso.
          // F3-FIX6: a que ficou 'criando' porque a conexão com o PSP não funcionou nunca chegou a ser agendada.
          // Fora da janela ela não será mais tentada: encerra como 'falhou' (sem dúvida, com a mesma mensagem honesta)
          // para liberar a parcela para o Pix ou boleto que o aviso manda gerar.
          const [scheduled, live] = await this.tx(scope, async (tx) => {
            const current = (await this.currentCharge(tx, scope, installment.installmentId)).charge;
            if (current && neverReachedPsp(current) === null) {
              const closed = await this.deps.charges.update(tx, scope, current.id, 'criando', { status: 'falhou', failureCode: PIX_AUTOMATICO_UNAVAILABLE_CODE,
                failureMessage: PIX_AUTOMATICO_MESSAGES.unavailable, outcomeUncertain: false, updatedBy: PIX_MANDATE_SYSTEM_ACTOR },
              { attemptedAt: current.attemptedAt });
              if (closed) {
                await this.deps.audit(scope, { action: 'charge.fail', resource: 'charges', recordId: current.id, actorKind: 'system', actorId: PIX_MANDATE_SYSTEM_ACTOR,
                  summary: 'Pix Automático não agendado: a conexão com o PSP não funcionou até a parcela sair da janela',
                  after: { failureCode: PIX_AUTOMATICO_UNAVAILABLE_CODE } }, tx);
              }
            }
            return [neverReachedPsp(current), neverReachedPsp(await this.deps.charges.liveForInstallment(tx, scope, installment.installmentId))] as const;
          });
          if (!scheduled && !live) await this.notice(scope, mandate, installment, 'fora_da_janela', PIX_AUTOMATICO_MESSAGES.outOfWindow, report);
          report.processed += 1;
        } catch {
          report.failed += 1;
        }
      }
    }
    return report;
  }

  private async schedule(scope: FinanceScope, mandate: PixMandateRecord, installment: MandateInstallment, automatico: PixAutomaticoProvider,
    report: MandateChargesReport): Promise<void> {
    const current = await this.tx(scope, (tx) => this.currentCharge(tx, scope, installment.installmentId));
    const existing = current.charge;
    const chargeId = mandateChargeId(installment.installmentId, current.generation);
    if (existing) {
      // Já agendada (ou recusada de vez): nada. Parada no meio (sem resposta do PSP): repete o MESMO pedido.
      if (existing.status === 'criando' && (existing.attemptedAt === null || this.isStale(existing))
        && await this.dispatch(scope, mandate, existing, automatico, report) === 'replaced') {
        await this.schedule(scope, mandate, installment, automatico, report);
      }
      return;
    }
    const staleOpenCents = installment.amountCents - installment.paidCents;
    if (mandate.maxAmountCents !== null && staleOpenCents > mandate.maxAmountCents) {
      await this.notice(scope, mandate, installment, 'acima_do_limite', PIX_AUTOMATICO_MESSAGES.overLimit(mandate.maxAmountCents), report);
      return;
    }
    const maxAmountCents = mandate.maxAmountCents;
    let overLimit: MandateInstallment | null = null;
    const inserted = await this.tx(scope, async (tx) => {
      // F3-FIX4 (6.2): a parcela é relida SOB TRAVA e o valor sai dela (não da leitura do início da rodada):
      // uma baixa parcial no meio do caminho não vira cobrança do valor antigo.
      const context = await this.deps.charges.installmentContext(tx, scope, installment.installmentId, { lock: true });
      if (!context || context.direction !== 'receber' || context.documentStatus !== 'ativo' || (context.status !== 'aberta' && context.status !== 'parcial')) return null;
      if (context.dueDate !== installment.dueDate) return null; // reprogramada no meio da rodada: a próxima vê a data nova
      const openCents = context.amountCents - context.paidCents;
      if (openCents < 1) return null;
      if (maxAmountCents !== null && openCents > maxAmountCents) {
        overLimit = { ...installment, amountCents: context.amountCents, paidCents: context.paidCents, status: context.status };
        return null;
      }
      if (await this.deps.charges.liveForInstallment(tx, scope, installment.installmentId)) return null; // já cobrada por outro meio
      const description = `${context.description} — parcela ${context.number}/${context.installmentsCount} — Pix Automático`.replace(/\s+/gu, ' ').trim().slice(0, 140);
      const outcome = await this.deps.charges.insert(tx, scope, {
        id: chargeId, installmentId: context.installmentId, kind: 'pix_automatico', provider: PIX_MANDATE_PROVIDER, simulated: this.deps.simulated,
        amountCents: openCents, dueDate: installment.dueDate, expiresAt: null, description, terms: { ...NO_TERMS }, maxInstallments: null,
        payer: context.payer ?? { name: 'Cliente', document: null, email: null, phone: null, address: null },
        publicTokenHash: chargeTokenHash(chargePublicToken(this.deps.tokenSecret, chargeId)), replacesChargeId: null,
        idempotencyKey: current.generation === 0 ? `pix-automatico:${installment.installmentId.toLowerCase()}`
          : `pix-automatico:${installment.installmentId.toLowerCase()}:${current.generation}`,
        createdBy: PIX_MANDATE_SYSTEM_ACTOR,
      });
      if (outcome !== 'inserted') return null;
      await this.deps.audit(scope, { action: 'charge.create', resource: 'charges', recordId: chargeId, actorKind: 'system', actorId: PIX_MANDATE_SYSTEM_ACTOR,
        summary: `Pix Automático agendado para a parcela ${context.number}/${context.installmentsCount}`,
        after: { installmentId: context.installmentId, kind: 'pix_automatico', mandateId: mandate.id, amountCents: openCents, dueDate: installment.dueDate } }, tx);
      return this.deps.charges.findById(tx, scope, chargeId);
    });
    if (overLimit && maxAmountCents !== null) {
      await this.notice(scope, mandate, overLimit, 'acima_do_limite', PIX_AUTOMATICO_MESSAGES.overLimit(maxAmountCents), report);
      return;
    }
    if (inserted) await this.dispatch(scope, mandate, inserted, automatico, report);
  }

  /**
   * F3-FIX4 (6.3): a cobrança do Pix Automático que vale para a parcela — a primeira geração que não foi
   * cancelada nem expirada (`charge: null` = nenhuma; `generation` = o número da próxima a criar).
   */
  private async currentCharge(tx: Tx, scope: FinanceScope, installmentId: string): Promise<{ charge: ChargeRecord | null; generation: number }> {
    for (let generation = 0; generation < PIX_AUTOMATICO_MAX_GENERATIONS; generation += 1) {
      const charge = await this.deps.charges.findById(tx, scope, mandateChargeId(installmentId, generation));
      if (!charge) return { charge: null, generation };
      if (!ENDED_STATUSES.has(charge.status)) return { charge, generation };
    }
    throw Object.assign(new Error('PIX_AUTOMATICO_TOO_MANY_ATTEMPTS'), { code: 'PIX_AUTOMATICO_TOO_MANY_ATTEMPTS' });
  }

  private isStale(charge: ChargeRecord): boolean {
    return this.deps.now().getTime() - Date.parse(charge.attemptedAt ?? charge.createdAt) >= STALE_MS;
  }

  /** As tentativas paradas (sem resposta, ou de quem caiu antes de mandar). */
  private stalled(scope: FinanceScope): Promise<ChargeRecord[]> {
    const staleBefore = new Date(this.deps.now().getTime() - STALE_MS).toISOString();
    return this.tx(scope, (tx) => this.deps.charges.stalledCreations(tx, scope, 'pix_automatico', staleBefore, STALLED_BATCH));
  }

  /** Alguma tentativa pode ter chegado ao PSP (a marca PSP_INDISPONIVEL diz que nenhuma passou da conexão). */
  private mayHaveLeft(charge: ChargeRecord): boolean {
    return charge.attemptedAt !== null && neverReachedPsp(charge) !== null;
  }

  /** Procura no PSP pela referência: `null` = ele respondeu que não existe; `undefined` = não deu para saber. */
  private async lookUp(scope: FinanceScope, charge: ChargeRecord): Promise<ProviderCharge | null | undefined> {
    try {
      const provider = await this.deps.router.byId(scope, PIX_MANDATE_PROVIDER);
      return await provider.getCharge(buildTxid(charge.id));
    } catch (error) {
      return error instanceof PaymentProviderError && error.code === 'PAYMENT_PROVIDER_REJECTED' && error.statusCode === 404 ? null : undefined;
    }
  }

  /** A parcela, travada, ainda pede exatamente esta cobrança? */
  private async stillAsked(tx: Tx, scope: FinanceScope, charge: ChargeRecord): Promise<boolean> {
    const now = await this.deps.charges.installmentContext(tx, scope, charge.installmentId, { lock: true });
    return now !== null && now.documentStatus === 'ativo' && (now.status === 'aberta' || now.status === 'parcial')
      && now.amountCents - now.paidCents === charge.amountCents && now.dueDate === charge.dueDate;
  }

  /** Grava a que existe no PSP. Se a parcela mudou, cancela lá também; `replaced` = não há mais cobrança viva dela. */
  private async record(scope: FinanceScope, charge: ChargeRecord, found: ProviderCharge, report: MandateChargesReport): Promise<'replaced' | null> {
    const target: ChargeStatus = found.status === 'cancelada' ? 'cancelada' : found.status === 'expirada' ? 'expirada' : 'ativa';
    const { done, asked } = await this.tx(scope, async (tx) => {
      const updated = await this.deps.charges.update(tx, scope, charge.id, 'criando', {
        ...providerPatch(found), status: target, failureCode: null, failureMessage: null,
        ...(target === 'cancelada' ? this.cancelled('Cancelada no PSP.') : {}),
      });
      return { done: updated, asked: updated !== null && await this.stillAsked(tx, scope, charge) };
    });
    if (!done || target !== 'ativa') return null;
    // Paga lá: quem dá a baixa é o aviso do PSP.
    if (asked || found.status === 'paga') {
      report.scheduled += 1;
      return null;
    }
    // Se o cancelamento falhar, ela segue 'ativa', com o id do PSP, e a rotina `cobranca-cancelamento-pendente` tenta de novo.
    const provider = await this.deps.router.byId(scope, PIX_MANDATE_PROVIDER);
    await provider.cancelCharge(done.providerChargeId!);
    await this.tx(scope, (tx) => this.close(tx, scope, done, 'ativa'));
    return 'replaced';
  }

  private cancelled(reason: string): ChargePatch {
    return { status: 'cancelada', cancelReason: reason, cancelledAt: this.deps.now().toISOString(), cancelledBy: PIX_MANDATE_SYSTEM_ACTOR, updatedBy: PIX_MANDATE_SYSTEM_ACTOR };
  }

  /** Encerra a que não vale mais, com trilha. */
  private async close(tx: Tx, scope: FinanceScope, charge: ChargeRecord, from: 'criando' | 'ativa'): Promise<void> {
    const reason = from === 'ativa' ? 'A parcela mudou: agendamento cancelado no PSP.' : 'O agendamento não chegou ao PSP e não vale mais para a parcela.';
    if (!await this.deps.charges.update(tx, scope, charge.id, from, this.cancelled(reason))) return;
    await this.deps.audit(scope, { action: 'charge.cancel', resource: 'charges', recordId: charge.id, actorKind: 'system', actorId: PIX_MANDATE_SYSTEM_ACTOR,
      summary: reason, after: { installmentId: charge.installmentId } }, tx);
  }

  /**
   * As tentativas paradas que a rodada não retomou: parcela encerrada, fora da janela ou sem mandato. Nunca manda nada
   * de novo; só pergunta, grava o que existe e encerra o que o PSP disse que não tem.
   */
  private async settleStalled(scope: FinanceScope, seen: ReadonlySet<string>, windowStart: string, connected: boolean, report: MandateChargesReport,
    checkpoint: () => Promise<void>): Promise<void> {
    for (const charge of await this.stalled(scope)) {
      if (seen.has(charge.installmentId.toLowerCase())) continue;
      await checkpoint();
      try {
        const found = this.mayHaveLeft(charge) ? await this.lookUp(scope, charge) : null;
        if (found) await this.record(scope, charge, found, report);
        else if (found === null) {
          await this.tx(scope, async (tx) => {
            if (await this.stillAsked(tx, scope, charge)) {
              // PSP desligado: a da janela espera ele voltar. A que nunca passou da conexão é encerrada logo abaixo, com a mensagem dela.
              if (!connected && charge.dueDate! >= windowStart) return;
              if (charge.dueDate! < windowStart && neverReachedPsp(charge) === null) return;
            }
            await this.close(tx, scope, charge, 'criando');
          });
        } else report.failed += 1;
      } catch {
        report.failed += 1;
      }
    }
  }

  /**
   * Agenda no PSP (compare-and-set do `attempted_at`: só um processo chama) e grava o resultado. `replaced`: a cobrança
   * não vale mais para a parcela e foi encerrada; quem chamou pode agendar a nova.
   */
  private async dispatch(scope: FinanceScope, mandate: PixMandateRecord, charge: ChargeRecord, automatico: PixAutomaticoProvider,
    report: MandateChargesReport): Promise<'replaced' | null> {
    // R-F7-89: o que pode ter saído é consultado antes de repetir.
    const known = this.mayHaveLeft(charge) ? await this.lookUp(scope, charge) : null;
    if (known) return this.record(scope, charge, known, report);
    const attemptedAt = this.deps.now().toISOString();
    // F3-FIX7b (achado A, lote 7): a tentativa nova LIMPA a marca PSP_INDISPONIVEL da anterior. Esta pode chegar ao
    // PSP; se ficar sem resposta, a cobrança segue 'criando' sem a marca (dúvida: nunca encerrada como 'falhou' sem
    // prova de que não chegou lá). A marca só volta se TODAS as tentativas pararam na conexão (ver abaixo: a
    // condição usa o registro de ANTES desta tentativa).
    const turn = await this.tx(scope, async (tx) => {
      const reserved = await this.deps.charges.update(tx, scope, charge.id, 'criando',
        { attemptedAt, failureCode: null, failureMessage: null, updatedBy: PIX_MANDATE_SYSTEM_ACTOR }, { attemptedAt: charge.attemptedAt });
      if (!reserved) return 'taken' as const;
      if (await this.stillAsked(tx, scope, charge)) return 'send' as const;
      // A parcela mudou: o valor antigo não sai. Sem saber se ele já saiu, a dúvida continua com a hora da tentativa de verdade.
      if (known === null) await this.close(tx, scope, reserved, 'criando');
      else await this.deps.charges.update(tx, scope, charge.id, 'criando', { attemptedAt: charge.attemptedAt, updatedBy: PIX_MANDATE_SYSTEM_ACTOR });
      return known === null ? 'replaced' as const : 'unknown' as const;
    });
    if (turn === 'taken') return null;
    if (turn === 'replaced') return turn;
    if (turn === 'unknown') throw new PaymentProviderError('PAYMENT_PROVIDER_UNAVAILABLE', 503);
    let result: ProviderCharge | null = null;
    let failure: PaymentProviderError | null = null;
    try {
      result = await automatico.scheduleMandateCharge({ chargeId: charge.id, providerMandateId: mandate.providerMandateId!, dueDate: charge.dueDate!,
        amountCents: charge.amountCents, ...(this.deps.timeZone ? { timeZone: this.deps.timeZone } : {}) });
    } catch (error) {
      failure = error instanceof PaymentProviderError ? error : new PaymentProviderError('PAYMENT_PROVIDER_UNAVAILABLE', 503);
    }
    if (result) return this.record(scope, charge, result, report);
    const fail = failure!;
    if (UNAVAILABLE_CODES.has(fail.code) && (charge.attemptedAt === null || charge.failureCode === PIX_AUTOMATICO_UNAVAILABLE_CODE)) {
      // Nenhuma tentativa desta cobrança chegou ao PSP (todas pararam na conexão): marca "nunca agendada", com a
      // mensagem honesta, e conta como falha da rodada. Se uma tentativa anterior ficou SEM RESPOSTA, a dúvida
      // continua (sem a marca) e a próxima rodada repete o mesmo pedido como antes.
      await this.tx(scope, (tx) => this.deps.charges.update(tx, scope, charge.id, 'criando', { failureCode: PIX_AUTOMATICO_UNAVAILABLE_CODE,
        failureMessage: PIX_AUTOMATICO_MESSAGES.unavailable, updatedBy: PIX_MANDATE_SYSTEM_ACTOR }));
      throw fail;
    }
    if (!DEFINITIVE_CODES.has(fail.code) || known === undefined) {
      // Sem resposta, ou recusa de agora com uma tentativa anterior que o PSP não confirmou nem negou: fica 'criando' e a
      // próxima rodada pergunta de novo.
      throw fail;
    }
    const message = PIX_AUTOMATICO_MESSAGES.rejected(fail.message || fail.code);
    await this.tx(scope, async (tx) => {
      const updated = await this.deps.charges.update(tx, scope, charge.id, 'criando', { status: 'falhou', failureCode: fail.code.slice(0, 100),
        failureMessage: message, outcomeUncertain: false, updatedBy: PIX_MANDATE_SYSTEM_ACTOR });
      if (updated) {
        await this.deps.audit(scope, { action: 'charge.fail', resource: 'charges', recordId: charge.id, actorKind: 'system', actorId: PIX_MANDATE_SYSTEM_ACTOR,
          summary: 'O PSP recusou o agendamento do Pix Automático', after: { failureCode: fail.code } }, tx);
      }
    });
    await this.notice(scope, mandate, { installmentId: charge.installmentId, dueDate: charge.dueDate!, amountCents: charge.amountCents, paidCents: 0, status: 'aberta' },
      'recusado_pelo_psp', message, report);
    return null;
  }

  private async notice(scope: FinanceScope, mandate: PixMandateRecord, installment: MandateInstallment, code: PixMandateNoticeCode, message: string,
    report: MandateChargesReport): Promise<void> {
    const amountCents = installment.amountCents - installment.paidCents;
    await this.tx(scope, async (tx) => {
      const inserted = await this.deps.mandates.insertNotice(tx, scope, {
        id: deterministicUuid('dz23:pix-auto-notice:v1', [installment.installmentId.toLowerCase(), code]), mandateId: mandate.id,
        installmentId: installment.installmentId, code, message: message.slice(0, 500), dueDate: installment.dueDate, amountCents, createdBy: PIX_MANDATE_SYSTEM_ACTOR,
      });
      if (inserted) {
        report.notices += 1;
        await this.deps.audit(scope, { action: 'charge.mandate.notice', resource: 'pix_mandates', recordId: mandate.id, actorKind: 'system',
          actorId: PIX_MANDATE_SYSTEM_ACTOR, summary: message.slice(0, 250), after: { installmentId: installment.installmentId, code, dueDate: installment.dueDate, amountCents } }, tx);
      }
    });
  }
}

function providerPatch(charge: ProviderCharge): ChargePatch {
  const patch: ChargePatch = { providerChargeId: charge.providerChargeId, updatedBy: PIX_MANDATE_SYSTEM_ACTOR };
  if (charge.txid) patch.txid = charge.txid.slice(0, 35);
  if (charge.pixCopiaECola) patch.pixCopiaECola = charge.pixCopiaECola.slice(0, 1000);
  return patch;
}

/* ------------------------------------------------------------------------------------------------
 * Rotina do worker
 * ---------------------------------------------------------------------------------------------- */

export type MandateChargesRuntime = { scheduler: Pick<MandateChargesScheduler<unknown>, 'run'> } | null;

/** Monta a rotina com o ambiente do processo; `null` quando o Pix não está ligado (PAYMENT_PIX_PROVIDER=none). */
export function defaultMandateChargesRuntime(ctx: FinanceJobContext): MandateChargesRuntime {
  const config = ConfigService.fromEnv();
  if (config.get('PAYMENT_PIX_PROVIDER') === 'none') return null;
  const env: PaymentRouterEnv = {
    NODE_ENV: config.get('NODE_ENV'),
    APP_PUBLIC_URL: config.get('APP_PUBLIC_URL'),
    PAYMENT_PIX_PROVIDER: config.get('PAYMENT_PIX_PROVIDER'),
    PIX_SIMULATOR_URL: config.get('PIX_SIMULATOR_URL'),
    PAYMENT_BOLETO_PROVIDER: 'none',
    PAYMENT_CARD_PROVIDER: 'none',
  };
  const connections = integrationPaymentConnections(new IntegrationConnectionService({
    repository: new DrizzleIntegrationConnectionRepository(ctx.database),
    audit: new DrizzleIntegrationAuditRecorder(ctx.database),
    crypto: new IntegrationCredentialCrypto({ secret: config.get('JWT_SECRET'), keyId: 'integration-v1' }),
    providers: new IntegrationProviderRegistry(),
  }));
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  // A trilha pede uma requisição: o worker usa uma sintética, sem sessão (actorKind: system).
  const systemRequest = { id: `worker:${PIX_AUTOMATICO_JOB}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const scheduler = new MandateChargesScheduler<DatabaseTransaction>({
    mandates: new DrizzlePixMandatesRepository(ctx.database),
    charges: new DrizzleChargesRepository(ctx.database),
    transaction: (scope, work) => ctx.database.withTenantScope(scope, work),
    router: createPaymentProviderRouter({ env, connections }),
    tokenSecret: config.get('JWT_SECRET'),
    simulated: env.PAYMENT_PIX_PROVIDER === 'simulador',
    audit: (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, { ...event, scope }, tx as DatabaseTransaction),
    now: () => ctx.now,
    timeZone: ctx.timeZone,
  });
  return { scheduler: scheduler as unknown as Pick<MandateChargesScheduler<unknown>, 'run'> };
}

export function createMandateChargesJob(build: (ctx: FinanceJobContext) => MandateChargesRuntime): FinanceJob {
  return {
    name: PIX_AUTOMATICO_JOB,
    everyMs: PIX_AUTOMATICO_EVERY_MS,
    notBeforeHour: PIX_AUTOMATICO_NOT_BEFORE_HOUR,
    // F3-FUSO: uma vez por dia de negócio da empresa, a partir das 9h LOCAIS dela.
    oncePerBusinessDay: true,
    async run(ctx) {
      let runtime: MandateChargesRuntime;
      try {
        runtime = build(ctx);
      } catch (error) {
        // Configuração perigosa (simulador em produção): falha a rotina com o código.
        throw Object.assign(new Error('PIX_AUTOMATICO_JOB_CONFIG_INVALID'), { code: error instanceof Error && /^[A-Z_]+$/u.test(error.message) ? error.message : 'PIX_AUTOMATICO_JOB_CONFIG_INVALID' });
      }
      if (!runtime) return { processed: 0, failed: 0 };
      const report = await runtime.scheduler.run(ctx.scope, ctx.checkpoint);
      if (report.scheduled > 0 || report.notices > 0) ctx.logger.info({ job: PIX_AUTOMATICO_JOB, scheduled: report.scheduled, notices: report.notices }, 'pix automático');
      return { processed: report.processed, failed: report.failed };
    },
  };
}

export const pixAutomaticoFinanceJob: FinanceJob = createMandateChargesJob(defaultMandateChargesRuntime);
