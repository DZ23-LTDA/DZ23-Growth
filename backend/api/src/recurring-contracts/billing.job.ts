import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { businessDateOf, businessToday } from '../../../shared/src/business-date.js';
import { formatBRL } from '../../../shared/src/money.js';
import { adjustmentDue, competenceOf } from '../../../shared/src/recurrence.js';
import { addDays } from '../sales/sales-totals.js';
import { PostgresSchedulerLeaseStore, SchedulerLeaseCoordinator } from '../scheduling/scheduler-lease.js';
import { LATE_NOTICE_NOTE, NO_NOTICE_NOTE, missingIndexNote } from './adjustment-defer-reason.js';
import {
  ADJUSTMENT_NOTICE_DAYS,
  RECURRING_BILLING_ACTOR,
  WorkspaceTaskNotices,
  adjustmentIndexWindow,
  adjustmentPendingFor,
  adjustmentProposalDate,
  billingGenerationDate,
  bpToPercentText,
  monthLabel,
  percentLabel,
  postgresAdjustmentLocks,
  repriceContract,
} from './adjustment.service.js';
import { postgresContractStock } from './contract-stock.js';
import { contractAmountCents, contractsTimeZoneOf, postgresContractsStore } from './contracts.service.js';
import { MAX_GENERATE_DAYS_BEFORE, PIX_AUTOMATICO_MANDATE_LEAD_DAYS } from './contracts.types.js';
import { advanceOf, handChargeQuestion, holdMonth, postgresHandCharges, reopenCancelledMonth, settleByHand } from './hand-charge.js';
import { BUYER_WAIT_CODE, dateLabel, isOurDelay, ourDelayText, releasedText, waitOf, waitedDueDate, waitingText } from './waiting-charge.js';

import type { AuditEvent } from '../audit-trail/index.js';
import type { GenerationGate, GenerationRun } from '../billing/index.js';
import type { DatabaseClient } from '../database/connection/client.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { IndexCode } from '../integrations/index-rates/index-rate.port.js';
import type { SaleFiscalBlock } from '../sales/sale-price.port.js';
import type { ConfirmedSaleCommand, FiscalBlockPolicy, PreparedConfirmedSale, SalesContext, SalesService } from '../sales/sales.service.js';
import type { AdjustmentLocks, ContractNotice, ContractNoticePort } from './adjustment.service.js';
import type { ContractStockPort } from './contract-stock.js';
import type { ContractsScope } from './contracts.repository.js';
import type { ContractsStore } from './contracts.service.js';
import type { HandChargeStore, HeldMonth } from './hand-charge.js';
import type { ContractAdjustmentRecord, ContractBillingSettings, ContractDiscount, ContractItemInput, ContractPatch, RecurringContract } from './contracts.types.js';

/**
 * F2-D4: gerador de cobranças recorrentes (`RecurringBillingJob.run({ now, tenantId?, companyId? })`).
 *
 * Para cada empresa com cobrança a gerar (lease por empresa, `scheduler_leases`), cada contrato
 * `ativo` cuja próxima data ≤ hoje + antecedência gera, NUMA transação: a linha em
 * `sales_contract_billings` (uma por competência — UNIQUE no banco), a venda confirmada
 * (`origin: 'contrato'`, `contractId`) pela C4 — que gera recebíveis e comissões pelas portas —, o
 * vínculo cobrança → venda, a próxima data (ou o encerramento ao atingir o fim) e a trilha. Se a
 * venda falhar, nada fica: nem a competência, nem número, nem título.
 *
 * Duas execuções ao mesmo tempo (dois processos, ou o lease expirado): a linha do contrato é travada
 * e reconferida (mesma situação, mesma próxima data, mesmo `updatedAt`); quem chega depois vê o
 * contrato já andado e só segue para a próxima competência — nunca duas cobranças da mesma.
 *
 * FIX-REV-C 1B-2: contrato ativo com a próxima data parada numa competência JÁ cobrada (cobrança existente e não
 * cancelada) → o gerador acerta a data para a próxima do calendário, sem cobrar de novo e sem contar uma vez a mais,
 * avisa o dono (`proxima_cobranca_acertada`), registra `NEXT_BILLING_DATE_REPAIRED` e segue pelas competências vencidas.
 * FIX-AUD-W8: se a cobrança dessa competência está CANCELADA, o gerador não cobra de novo nem pula o mês: a data fica onde
 * está e é falha visível (`BILLING_COMPETENCE_CANCELLED`: aviso ao dono, trilha e registro da execução) até uma pessoa decidir.
 * A saída é suspender e retomar o contrato depois do vencimento.
 * Contrato que não anda em nenhuma tentativa é falha visível (`BILLING_CONTRACT_BUSY`).
 *
 * R27 (C3): o valor cobrado é o da nota do ciclo, calculado antes da transação pela conta única (`priceSale`), com a competência como
 * data do fato. Preço com imposto dentro e nota travada: cobra e avisa. Preço sem imposto e nota travada (ou imposto que não dá para
 * calcular): não cobra e avisa.
 *
 * PEND-328: na mesma transação, a mercadoria da venda sai do estoque como na venda comum (`contract-stock.ts`). O que impede a baixa (sem saldo, lote
 * vencido, kit sem componentes) não impede a cobrança: a venda fica sem a baixa, e o dono do contrato recebe o aviso com o item e a falta.
 *
 * F2-FIX12 (LGPD): pessoa do contrato anonimizada → a competência NÃO é gerada (nem cobrança, venda ou
 * título); é falha do contrato (`PARTY_ANONYMIZED`), com aviso único e registro. A anonimização já recusa
 * pessoa com contrato ativo ou suspenso; isto é a defesa a mais. A conferência trava a pessoa (FOR SHARE)
 * na transação da competência: corre em fila com a anonimização (que trava a pessoa FOR UPDATE).
 *
 * Reajuste: 15 dias antes da GERAÇÃO da cobrança do aniversário cria `proposto` (percentual fixo ou
 * acumulado do índice) e um aviso na caixa de tarefas; na geração aplica o `proposto` (vira
 * `aplicado`, as linhas do contrato ficam repreçadas). Sem índice (ou sem aviso a tempo) → `adiado`,
 * cobra o valor atual, avisa ("Reajuste adiado: índice de <mês> ainda não publicado") e reavalia na
 * competência seguinte. Recusado → valor antigo.
 *
 * F3-FIX15: contrato com mandato Pix Automático ATIVO gera com antecedência efetiva = max(antecedência configurada,
 * `PIX_AUTOMATICO_MANDATE_LEAD_DAYS`), para a parcela cair na janela do agendamento (hoje + 2 a hoje + 10). Só
 * muda QUANDO a competência é gerada (e, junto, o dia da proposta de reajuste); competência, vencimento e valor
 * ficam iguais. Os mandatos ativos são lidos uma vez por empresa e execução; sem mandato ativo (ou revogado),
 * vale a antecedência configurada. Falha na leitura: segue a configurada e registra `PIX_MANDATE_READ_FAILED`.
 */

export const RECURRING_BILLING_LEASE_PREFIX = 'recurring-billing';
/** Teto de competências geradas por contrato numa execução (contrato muito atrasado anda aos poucos). */
export const MAX_BILLINGS_PER_CONTRACT_RUN = 36;
/** Até quando procurar empresas: antecedência máxima de geração + aviso do reajuste. */
export const DUE_HORIZON_DAYS = MAX_GENERATE_DAYS_BEFORE + ADJUSTMENT_NOTICE_DAYS;

export interface ContractBillingSaleInput {
  /** Contrato com as linhas e o desconto JÁ reajustados para esta competência. */
  contract: RecurringContract;
  competence: string;
  dueDate: string;
  issueDate: string;
  /** O combinado no contrato, sem o que soma por fora. */
  amountCents: number;
  idempotencyKey: string;
  /** R27: id que a cobrança vai ter; a conta do preço fica no nome dela. */
  billingId?: string;
  /** R27: a conta feita por `priceSale`. */
  price?: ContractBillingPrice;
}

/** R27: o que o cliente paga na competência. */
export interface ContractBillingPrice {
  agreedCents: number;
  taxesOnTopCents: number;
  totalCents: number;
  /** `null` = a nota pode sair. */
  fiscalBlock: SaleFiscalBlock | null;
  /** A venda preparada, para `createSale`. */
  sale: unknown;
}

/** A venda da cobrança, na transação do gerador (em produção: `SalesService`). */
export interface ContractBillingSalePort<Tx> {
  /** R27: calcula o valor da cobrança ANTES da transação. Sem ela, a cobrança é o combinado. */
  priceSale?(scope: ContractsScope, input: ContractBillingSaleInput & { billingId: string }, onFiscalBlock?: FiscalBlockPolicy): Promise<ContractBillingPrice>;
  /** `stockPending` (PEND-328): por que a mercadoria da venda não saiu do estoque; sem ele, saiu ou não havia mercadoria. */
  createSale(tx: Tx, scope: ContractsScope, input: ContractBillingSaleInput): Promise<{ id: string; number: number; totalCents: number; stockPending?: string }>;
}

/** Acumulado de 12 meses do índice (D2, `IndexRatesService.accumulated12m`). */
export interface BillingIndexRates {
  accumulated12m(index: IndexCode, endingCompetence: string): Promise<{ percent: string; months: string[] } | { missing: string[]; providerError?: string }>;
}

export interface BillingLeaseExecution {
  fencingToken: string;
  holderId: string;
  /** Renova o lease; lança se outra instância tomou (a execução para no próximo contrato). */
  checkpoint(): Promise<void>;
}

/** Lease por empresa (`SchedulerLeaseCoordinator` da F0). */
export interface BillingLease {
  run<T>(key: string, task: (lease: BillingLeaseExecution) => Promise<T>): Promise<{ acquired: false } | { acquired: true; value: T }>;
}

/** Empresas com contrato ativo cuja próxima cobrança vence até `until` (só ids). */
export interface DueCompaniesSource {
  list(until: string, tenantId?: string): Promise<ContractsScope[]>;
}

export type BillingError = { contractId?: string; competence?: string; code: string };

export interface BillingRunSummary {
  runDate: string;
  startedAt: string;
  finishedAt: string;
  status: 'concluida' | 'parcial' | 'falhou';
  holderId: string;
  fencingToken: string;
  contractsSeen: number;
  billingsGenerated: number;
  adjustmentsProposed: number;
  adjustmentsApplied: number;
  adjustmentsDeferred: number;
  contractsEnded: number;
  failures: number;
  errors: BillingError[];
}

/** F3-FIX15: contratos da empresa com mandato Pix Automático ATIVO (status 'ativa'). */
export interface BillingMandateSource<Tx> {
  contractsWithActiveMandate(tx: Tx, scope: ContractsScope): Promise<ReadonlySet<string>>;
}

/** F3-FIX15: antecedência efetiva da geração (com mandato ativo, no mínimo a janela do Pix Automático). */
export function effectiveBillingTiming(billing: Pick<ContractBillingSettings, 'generateDaysBefore'>, activeMandate: boolean): Pick<ContractBillingSettings, 'generateDaysBefore'> {
  return activeMandate ? { generateDaysBefore: Math.max(billing.generateDaysBefore, PIX_AUTOMATICO_MANDATE_LEAD_DAYS) } : { generateDaysBefore: billing.generateDaysBefore };
}

/** F2-FIX12: a pessoa do contrato está anonimizada (LGPD)? Na transação da competência. */
export interface BillingPartyGuard<Tx> {
  isAnonymized(tx: Tx, scope: ContractsScope, partyId: string): Promise<boolean>;
}

export interface BillingRunsStore<Tx> {
  record(tx: Tx, scope: ContractsScope, run: BillingRunSummary): Promise<void>;
}

export type BillingAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

export interface CompanyBillingResult extends ContractsScope {
  /** FUSO-3: o "hoje" desta empresa na execução (no fuso dela); ausente se o fuso não pôde ser lido. */
  runDate?: string;
  acquired: boolean;
  contracts: number;
  generated: number;
  proposed: number;
  applied: number;
  deferred: number;
  ended: number;
  failures: number;
  errors: BillingError[];
}

export interface RecurringBillingRunResult {
  companies: CompanyBillingResult[];
}

export type RecurringBillingJobOptions<Tx> = {
  store: ContractsStore<Tx>;
  locks: AdjustmentLocks<Tx>;
  sales: ContractBillingSalePort<Tx>;
  notices: ContractNoticePort<Tx>;
  runs: BillingRunsStore<Tx>;
  /** F2-FIX12: pessoa anonimizada não é cobrada. */
  parties: BillingPartyGuard<Tx>;
  /** F3-FIX15: mandatos Pix Automático ativos (antecedência mínima). Sem ela: nenhum contrato tem mandato. */
  mandates?: BillingMandateSource<Tx>;
  /** A cobrança que a pessoa fez à mão enquanto a do contrato não saía. */
  handCharges: HandChargeStore<Tx>;
  indexRates: (scope: ContractsScope) => BillingIndexRates;
  companies: DueCompaniesSource;
  lease: BillingLease;
  /** Sem assinatura do DZ23 nada novo é gerado (billing/generation-gate). Sem ela: gera normal. */
  generation?: GenerationGate;
  /** Trilha; todo evento do gerador sai com `actorId: system:contratos` e `actorKind: system`. */
  audit: BillingAuditWriter;
};

/** FUSO-3: o relógio da empresa numa execução: o "hoje" e o fuso que o decidiu. */
type CompanyDay = { today: string; timeZone: string };

/** Outra execução andou o contrato entre a leitura e a trava: só segue para a próxima competência. */
class BillingRaceError extends Error {
  constructor() {
    super('BILLING_RACE');
    this.name = 'BillingRaceError';
  }
}

/** FIX-REV-C 1B-2: com o contrato travado e sem mudança, a competência da próxima data já tem cobrança: a data está parada. */
class BillingAlreadyChargedError extends Error {
  constructor() {
    super('BILLING_ALREADY_CHARGED');
    this.name = 'BillingAlreadyChargedError';
  }
}

/** FIX-AUD-W8: a cobrança da competência existe e está cancelada: pular o mês ou cobrar de novo é decisão de uma pessoa. */
class BillingCompetenceCancelledError extends Error {
  readonly code = 'BILLING_COMPETENCE_CANCELLED';

  constructor() {
    super('BILLING_COMPETENCE_CANCELLED');
    this.name = 'BillingCompetenceCancelledError';
  }
}

/** A venda saiu com total diferente da cobrança: desfaz tudo (nunca título com valor diferente). */
class BillingAmountMismatchError extends Error {
  readonly code = 'BILLING_AMOUNT_MISMATCH';

  constructor() {
    super('BILLING_AMOUNT_MISMATCH');
    this.name = 'BillingAmountMismatchError';
  }
}

/** F2-FIX12: a pessoa do contrato foi anonimizada (LGPD): nada é gerado. */
class BillingPartyAnonymizedError extends Error {
  readonly code = 'PARTY_ANONYMIZED';

  constructor() {
    super('PARTY_ANONYMIZED');
    this.name = 'BillingPartyAnonymizedError';
  }
}

interface GenerateEffect {
  /** A competência já estava cobrada: só a próxima data foi acertada (nenhuma cobrança nova). */
  repaired?: true;
  /** A pessoa já tinha cobrado a competência à mão: o contrato andou, sem cobrança nova. */
  byHand?: true;
  /** Há uma cobrança à mão que pode ser a do mês: só ele espera a resposta da pessoa na tarefa, e o contrato segue. */
  asked?: true;
  applied: boolean;
  deferred: boolean;
  ended: boolean;
  notices: ContractNotice[];
}

/** As linhas e o valor da competência, já com o reajuste que vale nela. */
interface BillingTerms { items: ContractItemInput[]; discount: ContractDiscount; amountCents: number }

type Tally = Omit<CompanyBillingResult, keyof ContractsScope | 'acquired' | 'runDate'>;

const FAILURE_REASONS: Record<string, string> = {
  CREDIT_LIMIT_EXCEEDED: 'o cliente passou do limite de crédito (ou está com crédito bloqueado)',
  SALES_DISCOUNT_APPROVAL_REQUIRED: 'o desconto do contrato passa da alçada de quem aprova descontos',
  SALES_ITEM_INACTIVE: 'um item do contrato está inativo no catálogo',
  SALES_ITEM_NOT_FOUND: 'um item do contrato não existe mais no catálogo',
  SALES_PARTY_NOT_CUSTOMER: 'a pessoa do contrato não é mais um cliente ativo',
  SALES_SALESPERSON_NOT_FOUND: 'o vendedor do contrato está inativo',
  SALES_FINANCE_REF_UNKNOWN: 'a categoria, o centro de custo ou a conta do contrato não existe mais',
  PARTY_ANONYMIZED: 'o cliente do contrato foi anonimizado (LGPD) e não pode mais ser cobrado — encerre o contrato',
  BILLING_CONTRACT_BUSY: 'o contrato mudou várias vezes durante a cobrança',
  BILLING_COMPETENCE_CANCELLED: 'a cobrança deste mês já existe e está cancelada',
  SALES_FISCAL_NOT_READY: 'o preço do contrato é sem imposto e a nota deste mês ainda não pode sair pelo DZ23, então o total não está confirmado',
  SALES_TAX_UNKNOWN: 'o preço do contrato é sem imposto e ainda não dá para calcular o que soma por fora',
  FISCAL_RULES_OUTDATED: 'as regras de imposto do DZ23 ainda não foram atualizadas para este mês',
  PUBLIC_BUYER_UNCONFIRMED: 'o cadastro do cliente do contrato não diz se ele é particular ou órgão público',
  INVENTORY_CONCURRENT_UPDATE: 'o estoque de um item estava sendo alterado por outra operação',
  PUBLIC_BUYER_UNSUPPORTED: 'o cliente do contrato é órgão público, e o DZ23 ainda não calcula o imposto reduzido dessa venda',
};

const DEFAULT_FAILURE_ADVICE = 'Corrija o contrato ou o cadastro; o gerador tenta de novo na próxima execução.';
/** O que a pessoa faz quando corrigir o cadastro não resolve. */
const FAILURE_ADVICE: Record<string, string> = {
  BILLING_COMPETENCE_CANCELLED: 'O sistema não cobra o mês de novo nem passa para o seguinte sozinho, e o contrato fica parado até você decidir. '
    + 'Para seguir, suspenda e retome o contrato depois do vencimento deste mês: a cobrança volta na primeira data a partir do dia da retomada. '
    + 'Meses vencidos antes da retomada não são cobrados; se algum deve ser cobrado, faça uma venda.',
};

/** R27: o motivo e o que fazer, como a venda disse na recusa (sem dado do cliente). */
function fiscalAdvice(error: unknown): string | undefined {
  const reasons = reasonsOf(error);
  return reasons.length > 0 ? `${blockText(reasons)} O gerador tenta de novo na próxima execução.` : undefined;
}

function reasonsOf(error: unknown): SaleFiscalBlock['reasons'] {
  const reasons = (error as { details?: { reasons?: SaleFiscalBlock['reasons'] } } | null)?.details?.reasons;
  return Array.isArray(reasons) ? reasons : [];
}

const blockText = (reasons: SaleFiscalBlock['reasons']) => reasons.map((reason) => `Motivo: ${reason.message} O que fazer: ${reason.nextStep}`).join(' ');

/** Evento do gerador: quem age é o sistema (nunca a pessoa dona do contrato). */
export function systemAudit(audit: BillingAuditWriter): BillingAuditWriter {
  return (event, transaction) => audit({ ...event, actorId: RECURRING_BILLING_ACTOR, actorKind: 'system' }, transaction);
}

export class RecurringBillingJob<Tx = unknown> {
  private readonly options: RecurringBillingJobOptions<Tx>;
  private readonly audit: BillingAuditWriter;

  constructor(options: RecurringBillingJobOptions<Tx>) {
    this.options = options;
    this.audit = systemAudit(options.audit);
  }

  async run(input: { now: Date; tenantId?: string; companyId?: string }): Promise<RecurringBillingRunResult> {
    if (input.companyId !== undefined && input.tenantId === undefined) throw new Error('RECURRING_BILLING_TENANT_REQUIRED');
    // FUSO-3: cada empresa cobra pelo dia dela. A procura usa o dia UTC, que nunca é menor que o de um fuso do Brasil.
    const scopes = input.tenantId !== undefined && input.companyId !== undefined
      ? [{ tenantId: input.tenantId, companyId: input.companyId }]
      : await this.options.companies.list(addDays(input.now.toISOString().slice(0, 10), DUE_HORIZON_DAYS), input.tenantId);
    const companies: CompanyBillingResult[] = [];
    for (const scope of scopes) companies.push(await this.runCompany(scope, input.now));
    return { companies };
  }

  private async runCompany(scope: ContractsScope, now: Date): Promise<CompanyBillingResult> {
    const tally: Tally = { contracts: 0, generated: 0, proposed: 0, applied: 0, deferred: 0, ended: 0, failures: 0, errors: [] };
    const startedAt = new Date();
    let runDate: string | undefined;
    try {
      const timeZone = await contractsTimeZoneOf(this.options.store, scope);
      const day: CompanyDay = { today: businessToday(now, timeZone), timeZone };
      runDate = day.today;
      const outcome = await this.options.lease.run(`${RECURRING_BILLING_LEASE_PREFIX}:${scope.tenantId}:${scope.companyId}`, async (lease) => {
        await this.reopenCancelledMonths(scope, day.today, tally);
        const held = await this.options.store.transaction(scope, (tx) => this.options.handCharges.held(tx, scope));
        const contracts = await this.options.store.repository.list(scope, { status: 'ativo' });
        const withMandate = contracts.length + held.length > 0 ? await this.activeMandates(scope, tally) : new Set<string>();
        const generation = contracts.length + held.length > 0 ? await this.options.generation?.begin(scope, { now, today: day.today }) : undefined;
        for (const month of held) {
          await lease.checkpoint();
          await this.processHeld(scope, month, now, day, tally, withMandate.has(month.contractId), generation);
        }
        for (const summary of contracts) {
          await lease.checkpoint();
          tally.contracts += 1;
          // F2-FIX9: erro num contrato (ex.: leitura) é falha isolada dele; os demais da empresa seguem
          // e a execução é registrada. (A perda do lease em `checkpoint` continua abortando a empresa.)
          try {
            await this.processContract(scope, summary.id, now, day, tally, withMandate.has(summary.id), generation);
          } catch (error) {
            tally.failures += 1;
            tally.errors.push({ contractId: summary.id, code: errorCode(error, 'CONTRACT_FAILED') });
          }
        }
        await this.recordRun(scope, lease, startedAt, day.today, tally);
      });
      if (!outcome.acquired) return { ...scope, runDate, acquired: false, ...tally };
    } catch (error) {
      tally.failures += 1;
      tally.errors.push({ code: errorCode(error, 'COMPANY_RUN_FAILED') });
    }
    return { ...scope, ...(runDate === undefined ? {} : { runDate }), acquired: true, ...tally };
  }

  private async recordRun(scope: ContractsScope, lease: BillingLeaseExecution, startedAt: Date, today: string, tally: Tally): Promise<void> {
    const productive = tally.generated + tally.proposed + tally.applied + tally.deferred + tally.ended;
    const run: BillingRunSummary = {
      runDate: today,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      status: tally.failures === 0 ? 'concluida' : productive > 0 ? 'parcial' : 'falhou',
      holderId: lease.holderId,
      fencingToken: lease.fencingToken,
      contractsSeen: tally.contracts,
      billingsGenerated: tally.generated,
      adjustmentsProposed: tally.proposed,
      adjustmentsApplied: tally.applied,
      adjustmentsDeferred: tally.deferred,
      contractsEnded: tally.ended,
      failures: tally.failures,
      errors: tally.errors.slice(0, 200),
    };
    try {
      await this.options.store.transaction(scope, (tx) => this.options.runs.record(tx, scope, run));
    } catch (error) {
      // O registro da execução não desfaz cobrança já gerada; o erro volta no resultado.
      tally.errors.push({ code: errorCode(error, 'RUN_RECORD_FAILED') });
    }
  }

  /** F3-FIX15: contratos com mandato ativo; erro na leitura → nenhum (vale a antecedência configurada) e registro. */
  private async activeMandates(scope: ContractsScope, tally: Tally): Promise<ReadonlySet<string>> {
    const source = this.options.mandates;
    if (!source) return new Set<string>();
    try {
      return await this.options.store.transaction(scope, (tx) => source.contractsWithActiveMandate(tx, scope));
    } catch {
      tally.errors.push({ code: 'PIX_MANDATE_READ_FAILED' });
      return new Set<string>();
    }
  }

  /** Venda ou conta que valia por um mês e foi cancelada: o mês reabre antes de a rotina olhar os contratos. */
  private async reopenCancelledMonths(scope: ContractsScope, today: string, tally: Tally): Promise<void> {
    const { store, handCharges } = this.options;
    for (const link of await store.transaction(scope, (tx) => handCharges.cancelled(tx, scope))) {
      try {
        await reopenCancelledMonth(this.options, scope, link, { today, actorId: RECURRING_BILLING_ACTOR, audit: this.audit });
      } catch (error) {
        tally.failures += 1;
        tally.errors.push({ contractId: link.contractId, competence: link.competence, code: errorCode(error, 'HAND_CHARGE_REOPEN_FAILED') });
      }
    }
  }

  /** O mês que espera a resposta: respondido, ou sem a venda ou conta que gerou a dúvida, é cobrado; senão continua à espera, com um aviso por mês. */
  private async processHeld(scope: ContractsScope, held: HeldMonth, now: Date, day: CompanyDay, tally: Tally, activeMandate: boolean, generation?: GenerationRun): Promise<void> {
    const { contractId, competence, dueDate } = held;
    try {
      const contract = await this.options.store.repository.get(scope, contractId);
      if (!contract || contract.status === 'suspenso') return;
      if (contract.status === 'encerrado' && (contract.endedOn ?? dueDate) < dueDate) {
        await this.dropHeld(scope, held, `O contrato foi encerrado antes de ${dateLabel(dueDate)} e não cobra ${monthLabel(competence)}. Se esse mês deve ser cobrado, faça uma venda.`);
        return;
      }
      const timing = effectiveBillingTiming(contract.billing, activeMandate);
      if (generation?.blocks({ kind: 'contrato', id: contractId, generationDate: billingGenerationDate(timing, dueDate), createdAt: contract.createdAt })) return;
      try {
        const effect = await this.generate(scope, contract, competence, now, day, timing, held);
        // Perdeu a corrida para a resposta da pessoa ou para outra mudança do contrato: a rotina seguinte olha de novo.
        if (effect === 'race') return;
        if (effect.asked) tally.errors.push({ contractId, competence, code: 'HAND_CHARGE_UNANSWERED' });
        else if (!effect.byHand) tally.generated += 1;
        for (const notice of effect.notices) {
          await this.sendNotice(scope, notice).catch(() => { tally.errors.push({ contractId, competence, code: 'NOTICE_FAILED' }); });
        }
      } catch (error) {
        const code = errorCode(error, 'BILLING_FAILED');
        tally.failures += 1;
        tally.errors.push({ contractId, competence, code });
        await this.reportFailure(scope, contract, competence, code, fiscalAdvice(error), { today: day.today, dueDate, termDays: timing.generateDaysBefore, ours: isOurDelay(code, reasonsOf(error)) }).catch(() => {
          tally.errors.push({ contractId, competence, code: 'NOTICE_FAILED' });
        });
      }
    } catch (error) {
      tally.failures += 1;
      tally.errors.push({ contractId, competence, code: errorCode(error, 'HAND_CHARGE_HELD_FAILED') });
    }
  }

  private async dropHeld(scope: ContractsScope, held: HeldMonth, text: string): Promise<void> {
    const { store, handCharges, notices } = this.options;
    await store.transaction(scope, async (tx) => {
      const contract = await store.repository.lock(tx, scope, held.contractId);
      if (!await handCharges.release(tx, scope, held.id)) return;
      await notices.writeFailures(tx, scope, held, { status: 'open', text }, RECURRING_BILLING_ACTOR);
      await this.audit({
        action: 'contract.billing.hold_dropped', resource: 'sales_contracts', recordId: contract.id, scope,
        summary: `Contrato nº ${contract.number}: ${monthLabel(held.competence)} deixou de esperar a resposta, sem cobrança`, after: { competence: held.competence },
      }, store.auditTransaction(tx));
    });
  }

  /** Proposta de reajuste (quando é hora) e as competências vencidas, uma transação por competência. */
  private async processContract(scope: ContractsScope, id: string, now: Date, day: CompanyDay, tally: Tally, activeMandate = false, generation?: GenerationRun): Promise<void> {
    const { today } = day;
    // Só fica preenchido se NENHUMA tentativa andou o contrato.
    let stalled: { contract: RecurringContract; competence: string } | undefined;
    let progressed = false;
    for (let attempt = 0; attempt < MAX_BILLINGS_PER_CONTRACT_RUN; attempt += 1) {
      const contract = await this.options.store.repository.get(scope, id);
      if (!contract || contract.status !== 'ativo' || !contract.nextBillingDate || contract.billing.dayOfMonth === undefined) return;
      const dueDate = contract.nextBillingDate;
      const competence = competenceOf(dueDate);
      const timing = effectiveBillingTiming(contract.billing, activeMandate);
      try {
        if (await this.propose(scope, contract, now, today, timing)) tally.proposed += 1;
      } catch (error) {
        tally.failures += 1;
        tally.errors.push({ contractId: id, competence, code: errorCode(error, 'ADJUSTMENT_PROPOSE_FAILED') });
      }
      const generationDate = billingGenerationDate(timing, dueDate);
      if (generationDate > today) return;
      if (generation?.blocks({ kind: 'contrato', id, generationDate, createdAt: contract.createdAt })) return;
      try {
        const effect = await this.generate(scope, contract, competence, now, day, timing);
        if (effect === 'race') {
          if (!progressed) stalled = { contract, competence };
          continue;
        }
        progressed = true;
        stalled = undefined;
        if (effect.asked) tally.errors.push({ contractId: id, competence, code: 'HAND_CHARGE_UNANSWERED' });
        else if (effect.repaired) tally.errors.push({ contractId: id, competence, code: 'NEXT_BILLING_DATE_REPAIRED' });
        else if (!effect.byHand) tally.generated += 1;
        if (effect.applied) tally.applied += 1;
        if (effect.deferred) tally.deferred += 1;
        if (effect.ended) tally.ended += 1;
        // FIX9: o aviso vai DEPOIS da cobrança confirmada, em transação própria. Se a caixa de tarefas
        // falhar, a cobrança, a venda e o reajuste ficam; a falha do aviso vai para o registro da execução.
        for (const notice of effect.notices) {
          await this.sendNotice(scope, notice).catch(() => {
            tally.errors.push({ contractId: id, competence, code: 'NOTICE_FAILED' });
          });
        }
      } catch (error) {
        tally.failures += 1;
        const code = errorCode(error, 'BILLING_FAILED');
        tally.errors.push({ contractId: id, competence, code });
        await this.reportFailure(scope, contract, competence, code, fiscalAdvice(error), { today, dueDate, termDays: timing.generateDaysBefore, ours: isOurDelay(code, reasonsOf(error)) }).catch(() => {
          tally.errors.push({ contractId: id, competence, code: 'NOTICE_FAILED' });
        });
        return;
      }
    }
    if (!stalled) return;
    // FIX-REV-C 1B-2: todas as tentativas perderam a corrida; sem isto o contrato ficaria sem cobrança e sem ninguém saber.
    const { contract, competence } = stalled;
    tally.failures += 1;
    tally.errors.push({ contractId: id, competence, code: 'BILLING_CONTRACT_BUSY' });
    await this.reportFailure(scope, contract, competence, 'BILLING_CONTRACT_BUSY').catch(() => {
      tally.errors.push({ contractId: id, competence, code: 'NOTICE_FAILED' });
    });
  }

  /**
   * Cria o reajuste `proposto` da próxima cobrança quando chega o dia (15 dias antes da geração) e
   * ainda há tempo de avisar (antes do dia da geração). Índice ausente: nada agora (a geração adia).
   */
  private async propose(scope: ContractsScope, contract: RecurringContract, now: Date, today: string, timing: Pick<ContractBillingSettings, 'generateDaysBefore'> = contract.billing): Promise<boolean> {
    const adjustment = contract.adjustment;
    const dueDate = contract.nextBillingDate!;
    if (!adjustment) return false;
    if (today < adjustmentProposalDate(timing, dueDate) || today >= billingGenerationDate(timing, dueDate)) return false;
    const competence = competenceOf(dueDate);
    const records = await this.options.store.repository.listAdjustments(scope, contract.id);
    if (records.some((record) => record.competence === competence)) return false;
    if (!adjustmentPendingFor(contract, competence, records, (value) => adjustmentDue(contract, value))) return false;

    let percent: string;
    if (adjustment.mode === 'percentual_fixo') {
      percent = bpToPercentText(adjustment.percentBp);
    } else {
      const accumulated = await this.options.indexRates(scope).accumulated12m(adjustment.index, adjustmentIndexWindow(competence).ending);
      if ('missing' in accumulated) return false;
      percent = accumulated.percent;
    }
    const beforeCents = contractAmountCents(contract);
    const afterCents = repriceContract(contract, percent).amountCents;
    const deadline = addDays(billingGenerationDate(timing, dueDate), -1);

    return this.options.store.transaction(scope, async (tx) => {
      const created = await this.options.store.repository.insertAdjustmentOnce(tx, scope, {
        contractId: contract.id,
        competence,
        mode: adjustment.mode,
        ...(adjustment.mode === 'indice' ? { index: adjustment.index } : {}),
        accumulatedPercent: percent,
        beforeCents,
        afterCents,
        status: 'proposto',
        notifiedAt: now.toISOString(),
        note: adjustment.mode === 'indice'
          ? `Acumulado de 12 meses do ${adjustment.index.toUpperCase()} até ${monthLabel(adjustmentIndexWindow(competence).ending)}`
          : 'Percentual fixo do contrato',
      }, RECURRING_BILLING_ACTOR);
      if (!created) return false;
      await this.options.notices.notify(tx, scope, {
        kind: 'reajuste_proposto',
        contractId: contract.id,
        contractNumber: contract.number,
        competence,
        ownerId: contract.ownerId,
        title: `Reajuste proposto: contrato nº ${contract.number} (${monthLabel(competence)})`,
        message: `Reajuste de ${percentLabel(percent)} proposto para o contrato nº ${contract.number} a partir de ${monthLabel(competence)}: `
          + `de ${formatBRL(beforeCents)} para ${formatBRL(afterCents)}${plusTaxes(contract)}. Para recusar ou ajustar o percentual, abra o contrato até ${deadline}.`,
      });
      await this.audit({
        action: 'contract.adjustment.propose',
        resource: 'sales_contracts',
        recordId: contract.id,
        summary: `Contrato nº ${contract.number}: reajuste de ${percentLabel(percent)} proposto para ${monthLabel(competence)}`,
        after: { competence, status: 'proposto', accumulatedPercent: created.accumulatedPercent, beforeCents, afterCents },
        scope,
      }, this.options.store.auditTransaction(tx));
      return true;
    });
  }

  /**
   * Uma competência: reajuste, contrato (trava e reconfere), cobrança, venda, vínculo e trilha. `held`: o mês esperava a resposta e o contrato
   * já seguiu, então ele não anda de novo; o preço é o daquele dia se um reajuste entrou depois.
   */
  private async generate(scope: ContractsScope, seen: RecurringContract, competence: string, now: Date, day: CompanyDay, timing: Pick<ContractBillingSettings, 'generateDaysBefore'> = seen.billing, held?: HeldMonth): Promise<'race' | GenerateEffect> {
    const { store, locks, sales, notices, handCharges } = this.options;
    const dueDate = held?.dueDate ?? seen.nextBillingDate!;
    const records = await store.repository.listAdjustments(scope, seen.id);
    const contract = held && records.some((record) => record.status === 'aplicado' && record.competence > competence) ? { ...seen, ...held.terms } : seen;
    const pending = held ? null : adjustmentPendingFor(contract, competence, records, (value) => adjustmentDue(contract, value));
    // Motivo do adiamento lido ANTES da transação (o provedor de índice pode demorar).
    const deferReason = pending && !records.some((record) => record.competence === competence)
      ? await this.deferReason(scope, contract, competence)
      : undefined;
    const charge = { contractId: contract.id, competence };
    const chargeDue = async (tx: Tx): Promise<string> => {
      const wait = waitOf(await notices.waits(tx, scope, contract.id, competence), competence, billingGenerationDate(timing, dueDate));
      // O mês reaberto também não nasce vencido: conta o prazo do contrato de hoje.
      return wait || held || (await handCharges.monthOf(tx, scope, charge)).reopened ? waitedDueDate({ today: day.today, dueDate, termDays: timing.generateDaysBefore, chosen: wait?.billingDueDate }) : dueDate;
    };
    const { chargeDueDate, failedSince } = await store.transaction(scope, async (tx) => ({ chargeDueDate: await chargeDue(tx), failedSince: await notices.failedSince(tx, scope, charge) }));
    const billingId = randomUUID();
    const termsOf = (record: ContractAdjustmentRecord | undefined): BillingTerms => (pending && record?.status === 'proposto' && !noticeTooLate(record, timing, dueDate, day.timeZone)
      ? repriceContract(contract, record.accumulatedPercent!) : { items: contract.items, discount: contract.discount, amountCents: contractAmountCents(contract) });
    const saleInput = (terms: Pick<RecurringContract, 'items' | 'discount'>, amountCents: number) => ({
      contract: { ...contract, items: terms.items, discount: terms.discount }, competence, dueDate: chargeDueDate, issueDate: day.today, amountCents,
      idempotencyKey: `contrato:${contract.id}:${competence}`, billingId,
    });
    const expected = termsOf(records.find((record) => record.competence === competence));
    const price = await this.priceOf(scope, saleInput({ items: withIds(expected.items), discount: expected.discount }, expected.amountCents));

    try {
      return await store.transaction(scope, async (tx) => {
        // F2-FIX12: antes de qualquer gravação — pessoa anonimizada não é cobrada (a transação não grava nada).
        if (await this.options.parties.isAnonymized(tx, scope, contract.partyId)) throw new BillingPartyAnonymizedError();
        if (!held && ((await handCharges.monthOf(tx, scope, charge)).linked || (await handCharges.held(tx, scope, charge)).length > 0)) return this.skipSettledMonth(tx, scope, contract);
        if (failedSince !== null) {
          const amountsCents = [...new Set([contractAmountCents(contract), expected.amountCents, ...(price && 'totalCents' in price ? [price.totalCents] : [])])];
          const found = await handCharges.find(tx, scope, { ...charge, partyId: contract.partyId, amountsCents, since: failedSince });
          if (found) {
            const { explicit, ...hand } = found;
            const by = { now, today: day.today, actorId: RECURRING_BILLING_ACTOR, audit: this.audit, held };
            if (held) await this.lockUnmoved(tx, scope, seen);
            if (!explicit) {
              const moved = held ? undefined : await holdMonth(this.options, tx, scope, contract, by);
              if (moved === null) throw new BillingRaceError();
              if (moved) await this.assertUnmoved(contract, Promise.resolve(moved));
              else if (held!.heldOn.slice(0, 7) < day.today.slice(0, 7)) await notices.notify(tx, scope, stillHeldNotice(contract, competence, day.today));
              await notices.writeFailures(tx, scope, charge, { status: 'open', text: handChargeQuestion(competence, hand), set: { question: hand, ...(moved ? { heldOn: day.today } : {}) } }, RECURRING_BILLING_ACTOR);
              return { asked: true, applied: false, deferred: moved?.deferred ?? false, ended: moved !== undefined && !moved.nextDate, notices: [] };
            }
            const settled = await settleByHand(this.options, tx, scope, contract, hand, by);
            if (!settled) throw new BillingRaceError();
            if (!held) await this.assertUnmoved(contract, Promise.resolve(settled));
            return { byHand: true, applied: false, deferred: settled.deferred, ended: !held && !settled.nextDate, notices: [] };
          }
        }
        let { items, discount, amountCents } = termsOf(undefined);
        let applied: ContractAdjustmentRecord | undefined;
        let deferred: ContractAdjustmentRecord | undefined;
        const effects: ContractNotice[] = [];

        if (pending) {
          await locks.lock(tx, scope, contract.id, { competence });
          const current = (await store.repository.listAdjustments(scope, contract.id, tx)).find((record) => record.competence === competence);
          if (current?.status === 'proposto') {
            if (noticeTooLate(current, timing, dueDate, day.timeZone)) {
              deferred = await store.repository.updateAdjustment(tx, scope, current.id, {
                status: 'adiado', note: LATE_NOTICE_NOTE,
              }, RECURRING_BILLING_ACTOR);
            } else {
              ({ items, discount, amountCents } = termsOf(current));
              applied = await store.repository.updateAdjustment(tx, scope, current.id, {
                status: 'aplicado', afterCents: amountCents, decidedBy: current.decidedBy ?? RECURRING_BILLING_ACTOR, decidedAt: now.toISOString(),
              }, RECURRING_BILLING_ACTOR);
            }
          } else if (!current) {
            const adjustment = contract.adjustment!;
            deferred = await store.repository.insertAdjustmentOnce(tx, scope, {
              contractId: contract.id,
              competence,
              mode: adjustment.mode,
              ...(adjustment.mode === 'indice' ? { index: adjustment.index } : {}),
              beforeCents: amountCents,
              status: 'adiado',
              notifiedAt: now.toISOString(),
              note: deferReason ?? 'Reajuste adiado para a competência seguinte',
            }, RECURRING_BILLING_ACTOR) ?? undefined;
            if (!deferred) throw new BillingRaceError();
          }
          if (deferred) {
            effects.push({
              kind: 'reajuste_adiado',
              contractId: contract.id,
              contractNumber: contract.number,
              competence,
              ownerId: contract.ownerId,
              title: `Reajuste adiado: contrato nº ${contract.number} (${monthLabel(competence)})`,
              message: `${deferred.note ?? 'Reajuste adiado.'} A cobrança de ${monthLabel(competence)} sai pelo valor atual (${formatBRL(amountCents)}${plusTaxes(contract)}) e o reajuste é reavaliado na competência seguinte.`,
            });
          }
        }
        // O preço foi calculado com o reajuste lido antes; se a decisão mudou no meio, lê tudo de novo.
        if (JSON.stringify([items, discount]) !== JSON.stringify([expected.items, expected.discount])) throw new BillingRaceError();
        const totalCents = price && 'totalCents' in price ? price.totalCents : amountCents;

        let after: Pick<RecurringContract, 'items' | 'discount'> = contract;
        let nextDate = contract.nextBillingDate;
        if (held) {
          await this.lockUnmoved(tx, scope, seen);
          if (!await handCharges.release(tx, scope, held.id)) throw new BillingRaceError();
        } else {
          const { nextDate: next, patch: advance } = advanceOf(contract, contract.billingsGenerated + 1);
          const patch: ContractPatch = { ...advance, ...(applied ? { items, discount } : {}) };
          const updated = await store.repository.update(tx, scope, contract.id, patch, RECURRING_BILLING_ACTOR);
          if (updated.before.version !== contract.version || updated.before.status !== 'ativo' || updated.before.nextBillingDate !== dueDate) throw new BillingRaceError();
          ({ after } = updated);
          nextDate = next;
        }
        // Com o contrato travado: se a pessoa acabou de escolher outro vencimento, lê tudo de novo.
        if (await chargeDue(tx) !== chargeDueDate) throw new BillingRaceError();

        // O valor da cobrança é o que o cliente paga (com o que soma por fora), igual à venda, ao título e à nota.
        const billing = await store.repository.insertBillingOnce(tx, scope, { id: billingId, contractId: contract.id, competence, dueDate: chargeDueDate, amountCents: totalCents }, RECURRING_BILLING_ACTOR);
        if (!billing) throw new BillingAlreadyChargedError();
        // Só aqui: contrato que já andou ou competência já cobrada não é falha de preço.
        if (price && 'error' in price) throw price.error;
        const sale = await sales.createSale(tx, scope, { ...saleInput(after, amountCents), ...(price ? { price } : {}) });
        if (sale.totalCents !== totalCents) throw new BillingAmountMismatchError();
        if (price?.fiscalBlock) {
          effects.push({
            kind: 'nota_travada',
            contractId: contract.id,
            contractNumber: contract.number,
            competence,
            ownerId: contract.ownerId,
            title: `Cobrança sem nota: contrato nº ${contract.number} (${monthLabel(competence)})`,
            message: `A cobrança de ${monthLabel(competence)} do contrato nº ${contract.number} foi gerada (${formatBRL(totalCents)}), mas a nota dela não vai sair pelo DZ23. `
              + blockText(price.fiscalBlock.reasons),
          });
        }
        if (sale.stockPending) {
          effects.push({
            kind: 'estoque_sem_baixa',
            contractId: contract.id,
            contractNumber: contract.number,
            competence,
            ownerId: contract.ownerId,
            title: `Estoque sem baixa: contrato nº ${contract.number} (${monthLabel(competence)})`,
            message: `A cobrança de ${monthLabel(competence)} do contrato nº ${contract.number} foi gerada (venda nº ${sale.number}), mas a mercadoria não saiu do estoque. `
              + `${sale.stockPending} Depois de acertar, complete a venda em Configurações, Estoque, "Vendas sem baixa de estoque".`,
          });
        }
        await store.repository.updateBilling(tx, scope, billing.id, { salesDocumentId: sale.id }, RECURRING_BILLING_ACTOR);
        if (failedSince !== null) {
          await notices.writeFailures(tx, scope, charge, { status: 'completed', text: releasedText(day.today, chargeDueDate), set: { releasedOn: day.today, charge: { kind: 'venda', id: sale.id } } }, RECURRING_BILLING_ACTOR);
        }

        const auditTx = store.auditTransaction(tx);
        if (applied) {
          await this.audit({
            action: 'contract.adjustment.apply',
            resource: 'sales_contracts',
            recordId: contract.id,
            summary: `Contrato nº ${contract.number}: reajuste de ${percentLabel(applied.accumulatedPercent ?? '0')} aplicado em ${monthLabel(competence)}`,
            before: { competence, status: 'proposto', amountCents: contractAmountCents(contract) },
            after: { competence, status: 'aplicado', amountCents },
            scope,
          }, auditTx);
        }
        if (deferred) {
          await this.audit({
            action: 'contract.adjustment.defer',
            resource: 'sales_contracts',
            recordId: contract.id,
            summary: `Contrato nº ${contract.number}: reajuste de ${monthLabel(competence)} adiado`,
            after: { competence, status: 'adiado', note: deferred.note ?? null },
            scope,
          }, auditTx);
        }
        await this.audit({
          action: 'contract.billing.generate',
          resource: 'sales_contracts',
          recordId: contract.id,
          summary: `Contrato nº ${contract.number}: cobrança de ${monthLabel(competence)} gerada (venda nº ${sale.number})`,
          after: { competence, dueDate: chargeDueDate, ...(chargeDueDate === dueDate ? {} : { originalDueDate: dueDate }), amountCents: totalCents, ...(totalCents === amountCents ? {} : { agreedCents: amountCents, taxesOnTopCents: totalCents - amountCents }), saleId: sale.id, saleNumber: sale.number, nextBillingDate: nextDate ?? null, ...(sale.stockPending ? { stockPending: true } : {}) },
          scope,
        }, auditTx);
        if (!held && !nextDate) {
          await this.audit({
            action: 'contract.end',
            resource: 'sales_contracts',
            recordId: contract.id,
            summary: `Contrato nº ${contract.number} encerrado ao atingir o fim (última cobrança em ${dueDate})`,
            before: { status: 'ativo' },
            after: { status: 'encerrado', endedOn: dueDate },
            scope,
          }, auditTx);
        }
        return { applied: applied !== undefined, deferred: deferred !== undefined, ended: !held && !nextDate, notices: effects };
      });
    } catch (error) {
      if (error instanceof BillingRaceError) return 'race';
      if (error instanceof BillingAlreadyChargedError && !held) return this.repairNextDate(scope, contract, competence);
      throw error;
    }
  }

  /** R27: a conta do preço, fora da transação. A recusa volta como valor: quem decide se ela importa é a transação, com o contrato travado. */
  private async priceOf(scope: ContractsScope, input: ContractBillingSaleInput & { billingId: string }): Promise<ContractBillingPrice | { error: unknown } | undefined> {
    if (!this.options.sales.priceSale) return undefined;
    try {
      return await this.options.sales.priceSale(scope, input);
    } catch (error) {
      return { error };
    }
  }

  /** O contrato voltou atrás por um mês reaberto e passa por um que a cobrança à mão já cobriu, ou que espera a resposta: só segue, sem contar de novo. */
  private async skipSettledMonth(tx: Tx, scope: ContractsScope, contract: RecurringContract): Promise<GenerateEffect> {
    const { nextDate, patch } = advanceOf(contract, contract.billingsGenerated);
    await this.assertUnmoved(contract, this.options.store.repository.update(tx, scope, contract.id, patch, RECURRING_BILLING_ACTOR));
    return { byHand: true, applied: false, deferred: false, ended: !nextDate, notices: [] };
  }

  private async lockUnmoved(tx: Tx, scope: ContractsScope, seen: RecurringContract): Promise<void> {
    const { version, status } = await this.options.store.repository.lock(tx, scope, seen.id);
    if (version !== seen.version || status !== seen.status) throw new BillingRaceError();
  }

  private async assertUnmoved(contract: RecurringContract, updating: Promise<{ before: RecurringContract }>): Promise<void> {
    const { before } = await updating;
    if (before.version !== contract.version || before.status !== 'ativo' || before.nextBillingDate !== contract.nextBillingDate) throw new BillingRaceError();
  }

  /** FIX-REV-C 1B-2: a competência já foi cobrada; leva o contrato à próxima data (ou ao fim), sem cobrança nem venda nova. */
  private async repairNextDate(scope: ContractsScope, contract: RecurringContract, competence: string): Promise<'race' | GenerateEffect> {
    const { store } = this.options;
    const dueDate = contract.nextBillingDate!;
    try {
      return await store.transaction(scope, async (tx) => {
        const billings = await store.repository.listBillings(scope, contract.id, tx);
        const existing = billings.find((billing) => billing.competence === competence);
        if (!existing) throw new BillingRaceError();
        if (existing.status === 'cancelada') throw new BillingCompetenceCancelledError();
        // A contagem não anda (a cobrança existente já foi contada); só sobe se estiver menor que as cobranças gravadas.
        const billingsGenerated = Math.max(contract.billingsGenerated, billings.length);
        const { nextDate, patch } = advanceOf(contract, billingsGenerated);
        const { before } = await store.repository.update(tx, scope, contract.id, patch, RECURRING_BILLING_ACTOR);
        if (before.version !== contract.version || before.status !== 'ativo' || before.nextBillingDate !== dueDate) throw new BillingRaceError();
        const outcome = nextDate ? `a próxima cobrança passou para ${dateLabel(nextDate)}` : 'o contrato chegou ao fim e foi encerrado';
        await this.audit({
          action: 'contract.billing.date_repair',
          resource: 'sales_contracts',
          recordId: contract.id,
          summary: `Contrato nº ${contract.number}: ${monthLabel(competence)} já estava cobrada; ${outcome}`,
          before: { status: 'ativo', nextBillingDate: dueDate, billingsGenerated: contract.billingsGenerated },
          after: { status: nextDate ? 'ativo' : 'encerrado', nextBillingDate: nextDate ?? null, billingsGenerated },
          scope,
        }, store.auditTransaction(tx));
        return {
          repaired: true as const,
          applied: false,
          deferred: false,
          ended: !nextDate,
          notices: [{
            kind: 'proxima_cobranca_acertada' as const,
            contractId: contract.id,
            contractNumber: contract.number,
            competence,
            ownerId: contract.ownerId,
            title: `Data de cobrança acertada: contrato nº ${contract.number}`,
            message: `A próxima cobrança do contrato nº ${contract.number} estava parada em ${dateLabel(dueDate)}, mês que já tinha cobrança. `
              + `O sistema não cobrou ${monthLabel(competence)} de novo e ${outcome}. `
              + 'Meses vencidos que ficaram sem cobrança são gerados agora: abra o contrato, confira as cobranças e avise o cliente se houver mais de uma.',
          }],
        };
      });
    } catch (error) {
      if (error instanceof BillingRaceError) return 'race';
      throw error;
    }
  }

  /** "Reajuste adiado: índice de <mês> ainda não publicado" ou "sem o aviso de 15 dias". */
  private async deferReason(scope: ContractsScope, contract: RecurringContract, competence: string): Promise<string> {
    const adjustment = contract.adjustment;
    if (!adjustment || adjustment.mode === 'percentual_fixo') return NO_NOTICE_NOTE;
    try {
      const accumulated = await this.options.indexRates(scope).accumulated12m(adjustment.index, adjustmentIndexWindow(competence).ending);
      if ('missing' in accumulated) {
        const month = accumulated.missing[0] ?? adjustmentIndexWindow(competence).ending;
        return missingIndexNote(monthLabel(month));
      }
      return NO_NOTICE_NOTE;
    } catch {
      return missingIndexNote(monthLabel(adjustmentIndexWindow(competence).ending));
    }
  }

  /** Aviso (id determinístico: repetir não duplica) numa transação própria, fora da do dinheiro. */
  private async sendNotice(scope: ContractsScope, notice: ContractNotice): Promise<void> {
    await this.options.store.transaction(scope, async (tx) => { await this.options.notices.notify(tx, scope, notice); });
  }

  /** Aviso único (por contrato, competência e código) e trilha, numa transação própria. */
  private async reportFailure(scope: ContractsScope, contract: RecurringContract, competence: string, code: string, advice?: string,
    charge?: { today: string; dueDate: string; termDays: number; ours: boolean }): Promise<void> {
    const reason = FAILURE_REASONS[code] ?? 'houve um erro ao gerar a venda';
    const notice: ContractNotice = {
      kind: 'cobranca_falhou',
      contractId: contract.id,
      contractNumber: contract.number,
      competence,
      ownerId: contract.ownerId,
      code,
      title: `Cobrança não gerada: contrato nº ${contract.number} (${monthLabel(competence)})`,
      message: `A cobrança de ${monthLabel(competence)} do contrato nº ${contract.number} não foi gerada porque ${reason}. `
        + (FAILURE_ADVICE[code] ?? advice ?? DEFAULT_FAILURE_ADVICE),
    };
    await this.options.store.transaction(scope, async (tx) => {
      const { notices } = this.options;
      if (charge && (charge.ours || code === BUYER_WAIT_CODE)) {
        const chosen = (await notices.waits(tx, scope, contract.id, competence)).find((wait) => wait.competence === competence && wait.billingDueDate)?.billingDueDate;
        const newDueDate = waitedDueDate({ ...charge, chosen });
        notice.advice = charge.ours ? ourDelayText(charge.today, newDueDate) : waitingText({ ...charge, newDueDate, chosen: newDueDate === chosen });
        notice.message += ` ${notice.advice}`;
      }
      if (!(await notices.notify(tx, scope, notice))) {
        if (notice.advice) await notices.updateWait(tx, scope, { code, contractId: contract.id, competence }, { advice: notice.advice }, RECURRING_BILLING_ACTOR);
        return;
      }
      await this.audit({
        action: 'contract.billing.fail',
        resource: 'sales_contracts',
        recordId: contract.id,
        summary: `Contrato nº ${contract.number}: cobrança de ${monthLabel(competence)} não gerada (${code})`,
        after: { competence, code },
        scope,
      }, this.options.store.auditTransaction(tx));
    });
  }
}

/** Um por mês do calendário, junto das tarefas do mês parado: a pergunta entra nele, e a resposta fecha todas. */
const stillHeldNotice = (contract: RecurringContract, competence: string, today: string): ContractNotice => ({
  kind: 'cobranca_falhou', contractId: contract.id, contractNumber: contract.number, competence, ownerId: contract.ownerId, code: `HAND_CHARGE_UNANSWERED:${today.slice(0, 7)}`,
  title: `Cobrança ainda parada: contrato nº ${contract.number} (${monthLabel(competence)})`,
  message: `Em ${dateLabel(today)}, a cobrança de ${monthLabel(competence)} do contrato nº ${contract.number} continua parada à espera da sua resposta.`,
});

/** Contrato com preço sem imposto: o valor dito é o combinado. */
const plusTaxes = (contract: RecurringContract): string => (contract.priceTaxMode === 'sem' ? ' mais CBS e IBS' : '');

const withIds = (items: readonly ContractItemInput[]): RecurringContract['items'] => items.map((item) => ({ ...item, id: item.id ?? randomUUID(), discountCents: item.discountCents ?? 0 }));

/** Proposta avisada depois do dia da proposta (menos de 15 dias da geração): não aplica. */
function noticeTooLate(record: ContractAdjustmentRecord, timing: Pick<ContractBillingSettings, 'generateDaysBefore'>, dueDate: string, timeZone: string): boolean {
  if (!record.notifiedAt) return true;
  return businessDateOf(new Date(record.notifiedAt), timeZone) > adjustmentProposalDate(timing, dueDate);
}

/** Código do erro para o registro (só `A_Z0-9_`); o resto vira o código padrão, sem mensagem. */
function errorCode(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,79}$/u.test(code) ? code : fallback;
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes)
 * ---------------------------------------------------------------------------------------------- */

export class InMemoryBillingRuns implements BillingRunsStore<unknown> {
  readonly rows: Array<BillingRunSummary & ContractsScope> = [];

  async record(_tx: unknown, scope: ContractsScope, run: BillingRunSummary): Promise<void> {
    this.rows.push({ ...run, ...scope });
  }
}

/** F2-FIX12: pessoas anonimizadas em memória (chave `tenant:empresa:pessoa`). */
export class InMemoryBillingParties implements BillingPartyGuard<unknown> {
  readonly anonymized = new Set<string>();

  async isAnonymized(_tx: unknown, scope: ContractsScope, partyId: string): Promise<boolean> {
    return this.anonymized.has(`${scope.tenantId}:${scope.companyId}:${partyId}`);
  }
}

/** F3-FIX15: mandatos ativos em memória (chave `tenant:empresa:contrato`). */
export class InMemoryBillingMandates implements BillingMandateSource<unknown> {
  readonly active = new Set<string>();

  activate(scope: ContractsScope, contractId: string): void {
    this.active.add(`${scope.tenantId}:${scope.companyId}:${contractId}`);
  }

  revoke(scope: ContractsScope, contractId: string): void {
    this.active.delete(`${scope.tenantId}:${scope.companyId}:${contractId}`);
  }

  async contractsWithActiveMandate(_tx: unknown, scope: ContractsScope): Promise<ReadonlySet<string>> {
    const prefix = `${scope.tenantId}:${scope.companyId}:`;
    return new Set([...this.active].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length)));
  }
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

/**
 * F3-FIX15: contratos com mandato Pix Automático 'ativa' (RLS da empresa + filtro explícito; dz23_app já lê
 * `fin_pix_mandates` pela política de SELECT da E6). Só ids (índice `fin_pix_mandates_status_idx`).
 */
export const postgresBillingMandates: BillingMandateSource<DatabaseTransaction> = {
  async contractsWithActiveMandate(tx, scope) {
    const result = await tx.execute(sql`
      SELECT DISTINCT contract_id::text AS contract_id FROM public.fin_pix_mandates
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND status = 'ativa'
    `);
    return new Set((result.rows as Array<{ contract_id: string }>).map((row) => String(row.contract_id).toLowerCase()));
  },
};

/**
 * F2-FIX12: a pessoa do contrato, na transação da competência (RLS da empresa + filtro explícito). FOR
 * SHARE: espera a anonimização em curso (FOR UPDATE na mesma linha) e não deixa ela começar no meio.
 * Pessoa que sumiu conta como anonimizada (falha fechada: não cobra quem não existe).
 */
export const postgresBillingParties: BillingPartyGuard<DatabaseTransaction> = {
  async isAnonymized(tx, scope, partyId) {
    const result = await tx.execute(sql`
      SELECT anonymized_at IS NOT NULL AS anonymized FROM public.parties
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${partyId}::uuid
       FOR SHARE
    `);
    const row = result.rows[0] as { anonymized: boolean } | undefined;
    return row === undefined || row.anonymized === true;
  },
};

export const postgresBillingRuns: BillingRunsStore<DatabaseTransaction> = {
  async record(tx, scope, run) {
    await tx.execute(sql`
      INSERT INTO public.recurring_billing_runs (id, tenant_id, company_id, run_date, started_at, finished_at, status, holder_id, fencing_token,
        contracts_seen, billings_generated, adjustments_proposed, adjustments_applied, adjustments_deferred, contracts_ended, failures, errors,
        created_by, updated_by)
      VALUES (${randomUUID()}::uuid, ${scope.tenantId}, ${scope.companyId}, ${run.runDate}::date, ${run.startedAt}::timestamptz, ${run.finishedAt}::timestamptz,
        ${run.status}, ${run.holderId.slice(0, 200)}, ${run.fencingToken}::bigint, ${run.contractsSeen}, ${run.billingsGenerated}, ${run.adjustmentsProposed},
        ${run.adjustmentsApplied}, ${run.adjustmentsDeferred}, ${run.contractsEnded}, ${run.failures}, ${JSON.stringify(run.errors)}::jsonb,
        ${RECURRING_BILLING_ACTOR}, ${RECURRING_BILLING_ACTOR})
    `);
  },
};

/** Empresas com cobrança pela função SECURITY DEFINER (só dz23_scheduler executa; devolve só ids). */
export function postgresDueCompanies(client: Pick<DatabaseClient, 'execute'>): DueCompaniesSource {
  return {
    async list(until, tenantId) {
      const result = await client.execute(sql`SELECT tenant_id, company_id FROM dz23_private.recurring_billing_due_companies(${until}::date)`);
      return (result.rows as Array<{ tenant_id: string; company_id: string }>)
        .map((row) => ({ tenantId: String(row.tenant_id), companyId: String(row.company_id) }))
        .filter((scope) => tenantId === undefined || scope.tenantId === tenantId);
    },
  };
}

/**
 * A venda da cobrança pela C4, na transação do gerador. Quem "cria" a venda é o dono do contrato
 * (para a venda ficar com o mesmo dono — "só os seus"); a trilha marca o sistema. Sem aprovação:
 * desconto acima da alçada ou limite de crédito estourado recusam (falha fechada, com aviso). `stock`: a baixa da mercadoria, depois da venda.
 */
export function salesServiceBillingPort<Tx = DatabaseTransaction>(sales: SalesService<Tx>, audit: BillingAuditWriter, stock?: ContractStockPort<Tx>): ContractBillingSalePort<Tx> & Required<Pick<ContractBillingSalePort<Tx>, 'priceSale'>> {
  const systemWriter = systemAudit(audit);
  const contextOf = (scope: ContractsScope, contract: RecurringContract): SalesContext => ({
    scope,
    actorId: contract.ownerId,
    canApprove: false,
    audit: systemWriter,
    authorize: () => undefined,
  });
  const commandOf = (input: ContractBillingSaleInput): ConfirmedSaleCommand & { origin: 'contrato' } => {
    const contract = input.contract;
    return {
      partyId: contract.partyId,
      issueDate: input.issueDate,
      items: contract.items.map((item) => ({
        itemId: item.itemId,
        ...(item.variantId ? { variantId: item.variantId } : {}),
        description: item.description,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
        discountCents: item.discountCents,
      })),
      ...(contract.discount.value > 0 ? { discount: contract.discount } : {}),
      installments: [{ number: 1, dueDate: input.dueDate, amountCents: input.amountCents, method: contract.billing.paymentMethod }],
      notes: `Contrato nº ${contract.number} · competência ${monthLabel(input.competence)}`,
      contractId: contract.id,
      origin: 'contrato',
      idempotencyKey: input.idempotencyKey,
      ...(contract.salespersonId ? { salespersonId: contract.salespersonId } : {}),
      ...(contract.financeCategoryId ? { financeCategoryId: contract.financeCategoryId } : {}),
      ...(contract.costCenterId ? { costCenterId: contract.costCenterId } : {}),
      ...(contract.bankAccountId ? { bankAccountId: contract.bankAccountId } : {}),
    };
  };
  return {
    async priceSale(scope, input, onFiscalBlock = 'accept') {
      const { contract, billingId, competence } = input;
      const sale = await sales.prepareConfirmedSale(contextOf(scope, contract), {
        ...commandOf(input), onFiscalBlock,
        contractCycle: { contractId: contract.id, billingId, competence, ...(contract.priceTaxMode ? { priceTaxMode: contract.priceTaxMode } : {}) },
      });
      return { agreedCents: sale.agreedCents, taxesOnTopCents: sale.taxesOnTopCents, totalCents: sale.totalCents, fiscalBlock: sale.fiscalBlock, sale };
    },
    async createSale(tx, scope, input) {
      const context = contextOf(scope, input.contract);
      const sale = input.price ? await sales.confirmPreparedSaleInTransaction(tx, context, input.price.sale as PreparedConfirmedSale)
        : await sales.createConfirmedSaleInTransaction(tx, context, commandOf(input));
      const stockPending = await stock?.deliver(tx, sale, input.contract.number);
      return { id: sale.id, number: sale.number, totalCents: sale.totals.totalCents, ...(stockPending ? { stockPending } : {}) };
    },
  };
}

export type PostgresRecurringBillingJobOptions = {
  database: DatabaseService;
  sales: SalesService<DatabaseTransaction>;
  audit: BillingAuditWriter;
  indexRates: (scope: ContractsScope) => BillingIndexRates;
  /** Sem ela: o razão de estoque (`postgresContractStock`). */
  stock?: ContractStockPort<DatabaseTransaction>;
  /** Sem ela: a função do banco pelo cliente do agendador (DATABASE_SCHEDULER_URL). */
  companies?: DueCompaniesSource;
  /** Sem ele: `SchedulerLeaseCoordinator` sobre `scheduler_leases`. */
  lease?: BillingLease;
  leaseMs?: number;
  /** A assinatura da empresa decide se a rotina gera (worker: `workerGenerationGate`). */
  generation: GenerationGate;
};

/** O gerador no Postgres: repositórios da D1, venda da C4, aviso em Tarefas, lease da F0. */
export function postgresRecurringBillingJob(options: PostgresRecurringBillingJobOptions): RecurringBillingJob<DatabaseTransaction> {
  const { database } = options;
  return new RecurringBillingJob<DatabaseTransaction>({
    store: postgresContractsStore(database),
    locks: postgresAdjustmentLocks,
    sales: salesServiceBillingPort(options.sales, options.audit, options.stock ?? postgresContractStock(options.audit)),
    notices: new WorkspaceTaskNotices(),
    runs: postgresBillingRuns,
    parties: postgresBillingParties,
    mandates: postgresBillingMandates,
    handCharges: postgresHandCharges,
    indexRates: options.indexRates,
    companies: options.companies ?? postgresDueCompanies(database.getSchedulerClient()),
    lease: options.lease ?? new SchedulerLeaseCoordinator(new PostgresSchedulerLeaseStore(database), options.leaseMs ?? 10 * 60_000),
    audit: options.audit,
    generation: options.generation,
  });
}
