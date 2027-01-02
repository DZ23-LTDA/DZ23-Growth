import { hkdfSync } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { MoneyError, applyPercentDecimal, formatBRL } from '../../../shared/src/money.js';
import { lastMonths } from '../integrations/index-rates/index-rate.port.js';
import { SalesError } from '../sales/sales.errors.js';
import { addDays } from '../sales/sales-totals.js';
import { adjustmentDeferReason } from './adjustment-defer-reason.js';
import { isUuid } from './contracts-validation.js';
import { ContractApiError, assertVersion, contractAmountCents, contractNotFound, discountApprovalRequired, discountSinceOrigin, requireVersions } from './contracts.service.js';
import { RECURRING_BILLING_ACTOR } from './contracts.types.js';
import { WAIT_CODES } from './waiting-charge.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { AdjustmentDeferReason } from './adjustment-defer-reason.js';
import type { ContractsScope } from './contracts.repository.js';
import type { ContractVersion, ContractsContext, ContractsStore } from './contracts.service.js';
import type {
  ContractAdjustmentPatch,
  ContractAdjustmentRecord,
  ContractBillingSettings,
  ContractDiscount,
  ContractItemInput,
  RecurringContract,
  RecurringContractItem,
} from './contracts.types.js';
import type { HandCharge } from './hand-charge.js';
import type { ChargeWait } from './waiting-charge.js';

/**
 * F2-D4: reajuste do contrato recorrente — regras puras (janela do índice, data da proposta,
 * repreço), o aviso na caixa de tarefas e o serviço das rotas (listar, recusar, editar o percentual).
 *
 * Regra do dinheiro (risco 2 do plano): o reajuste aplicado REPREÇA as linhas do contrato (preço
 * unitário, desconto da linha e desconto em valor do cabeçalho, cada um por `applyPercentDecimal`
 * de money.ts) e o valor reajustado é o total da C2 sobre as linhas repreçadas. O MESMO número vai
 * para a proposta, para a cobrança e para a venda — nunca dois arredondamentos diferentes.
 *
 * Regra do aviso (regra 0.8): o reajuste só é aplicado com aviso de 15 dias antes da GERAÇÃO da
 * cobrança (vencimento − antecedência − 15). O índice usado é o acumulado dos 12 meses que terminam
 * 2 meses antes da competência (o mês anterior costuma sair só no dia 10 do mês seguinte).
 */

export { RECURRING_BILLING_ACTOR };
/** Dias de aviso antes da geração da cobrança. */
export const ADJUSTMENT_NOTICE_DAYS = 15;
/** O acumulado termina este número de meses antes da competência do reajuste. */
export const ADJUSTMENT_INDEX_LAG_MONTHS = 2;

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'] as const;

/** Competência deslocada em `months` meses ("2028-01", −2 → "2027-11"). */
export function shiftCompetence(competence: string, months: number): string {
  const [year, month] = [Number(competence.slice(0, 4)), Number(competence.slice(5, 7))];
  const value = year * 12 + (month - 1) + months;
  return `${String(Math.floor(value / 12)).padStart(4, '0')}-${String((value % 12) + 1).padStart(2, '0')}`;
}

/** Os 12 meses do índice para o reajuste da competência (terminam 2 meses antes dela). */
export function adjustmentIndexWindow(competence: string): { ending: string; months: string[] } {
  const ending = shiftCompetence(competence, -ADJUSTMENT_INDEX_LAG_MONTHS);
  return { ending, months: lastMonths(ending, 12) };
}

/** Dia em que o gerador cria a proposta: 15 dias antes da geração (vencimento − antecedência − 15). */
export function adjustmentProposalDate(billing: Pick<ContractBillingSettings, 'generateDaysBefore'>, dueDate: string): string {
  return addDays(dueDate, -(billing.generateDaysBefore + ADJUSTMENT_NOTICE_DAYS));
}

/** Dia em que a cobrança é gerada (vencimento − antecedência). */
export function billingGenerationDate(billing: Pick<ContractBillingSettings, 'generateDaysBefore'>, dueDate: string): string {
  return addDays(dueDate, -billing.generateDaysBefore);
}

/** Pontos-base → percentual decimal com 2 casas (525 → "5.25"; −50 → "-0.50"). */
export function bpToPercentText(bp: number): string {
  const absolute = Math.abs(bp);
  return `${bp < 0 ? '-' : ''}${Math.trunc(absolute / 100)}.${String(absolute % 100).padStart(2, '0')}`;
}

/** "2027-11" → "novembro/2027". */
export function monthLabel(competence: string): string {
  return `${MONTHS[Number(competence.slice(5, 7)) - 1] ?? competence.slice(5, 7)}/${competence.slice(0, 4)}`;
}

/** "4.832100" → "4,8321 %" (até 4 casas, vírgula). */
export function percentLabel(percent: string): string {
  const [integer = '0', fraction = ''] = percent.replace(/^\+/u, '').split('.');
  const trimmed = fraction.replace(/0+$/u, '').padEnd(2, '0').slice(0, 4);
  return `${integer},${trimmed} %`;
}

/**
 * Linhas e desconto repreçados pelo percentual (`applyPercentDecimal`), e o total da C2 sobre elas.
 * Desconto percentual do cabeçalho não muda (já acompanha o preço).
 */
export function repriceContract(contract: Pick<RecurringContract, 'items' | 'discount'>, percent: string): { items: ContractItemInput[]; discount: ContractDiscount; amountCents: number } {
  const items: RecurringContractItem[] = contract.items.map((item) => ({
    ...item,
    unitPriceCents: applyPercentDecimal(item.unitPriceCents, percent),
    discountCents: applyPercentDecimal(item.discountCents, percent),
    // A alta do reajuste sobe a origem junto; a queda não, e continua contando no limite de desconto.
    ...(percent.startsWith('-') ? { originUnitCents: item.originUnitCents ?? item.unitPriceCents }
      : item.originUnitCents === undefined ? {} : { originUnitCents: applyPercentDecimal(item.originUnitCents, percent) }),
  }));
  const discount: ContractDiscount = contract.discount.type === 'valor'
    ? { type: 'valor', value: applyPercentDecimal(contract.discount.value, percent) }
    : { ...contract.discount };
  return { items, discount, amountCents: contractAmountCents({ items, discount }) };
}

/**
 * O reajuste está pendente nesta competência? `aniversario`: mês do reajuste a partir do 2º ano
 * (`adjustmentDue` da D1); `adiado`: o último reajuste do contrato antes dela ficou adiado (sem índice
 * ou sem aviso a tempo) e ainda não foi decidido. Contrato sem reajuste: nunca.
 */
export function adjustmentPendingFor(
  contract: Pick<RecurringContract, 'adjustment' | 'billing'>,
  competence: string,
  records: readonly ContractAdjustmentRecord[],
  anniversary: (competence: string) => boolean,
): 'aniversario' | 'adiado' | null {
  if (!contract.adjustment) return null;
  if (anniversary(competence)) return 'aniversario';
  const previous = records.filter((record) => record.competence < competence).sort((a, b) => a.competence.localeCompare(b.competence)).at(-1);
  return previous?.status === 'adiado' ? 'adiado' : null;
}

/* ------------------------------------------------------------------------------------------------
 * Aviso na caixa de tarefas
 * ---------------------------------------------------------------------------------------------- */

/** Até onde uma espera anterior pode ter segurado a competência: o que a rotina gera numa execução. */
const WAIT_MONTHS = 36;

export type ContractNoticeKind = 'reajuste_proposto' | 'reajuste_adiado' | 'cobranca_falhou' | 'proxima_cobranca_acertada' | 'nota_travada' | 'estoque_sem_baixa';

export interface ContractNotice {
  kind: ContractNoticeKind;
  contractId: string;
  contractNumber: number;
  competence: string;
  /** Dono do contrato: a tarefa fica com ele ("só os seus" vê). */
  ownerId: string;
  title: string;
  message: string;
  /** Código do erro (só na falha da cobrança). */
  code?: string;
  /** R-R27-B6-06: o trecho de `message` que muda com os dias (o vencimento com que a cobrança sairá). */
  advice?: string;
}

/**
 * Id do aviso derivado (HKDF-SHA256, 16 bytes) de inquilino + empresa + contrato + competência + tipo
 * (+ código): o mesmo aviso nunca entra duas vezes, mesmo com o gerador rodando de novo ou em
 * paralelo. Não é hash de senha: é a identidade do aviso virando identificador.
 */
export function contractNoticeId(scope: ContractsScope, notice: Pick<ContractNotice, 'kind' | 'contractId' | 'competence'> & { code?: string }): string {
  const material = `f2-d4:notice\u0000${scope.tenantId}\u0000${scope.companyId}\u0000${notice.contractId}\u0000${notice.competence}\u0000${notice.kind}\u0000${notice.code ?? ''}`;
  const hex = Buffer.from(hkdfSync('sha256', material, 'dz23:contract-notice-id:v1', '', 16)).toString('hex');
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export interface ContractNoticePort<Tx> {
  /** Grava o aviso na transação de quem chama; `false` quando o mesmo aviso já existia. */
  notify(tx: Tx, scope: ContractsScope, notice: ContractNotice): Promise<boolean>;
  /** R-R27-B6-06: as esperas desta competência e das anteriores, até 36 meses. */
  waits(tx: Tx, scope: ContractsScope, contractId: string, competence: string): Promise<ChargeWait[]>;
  /** Atualiza a tarefa da espera; do texto, troca só o trecho `advice` (o que a pessoa escreveu fica). `false` = nada mudou. */
  updateWait(tx: Tx, scope: ContractsScope, wait: WaitKey, patch: WaitPatch, actorId: string): Promise<boolean>;
  /** Desde quando há tarefa "Cobrança não gerada" desta competência, por qualquer motivo; `null` = nunca houve. */
  failedSince(tx: Tx, scope: ContractsScope, charge: ChargeKey): Promise<string | null>;
  /** O que aconteceu com o mês, nas tarefas "Cobrança não gerada" dele: saiu, foi cobrado à mão, pergunta, resposta ou reabertura. */
  writeFailures(tx: Tx, scope: ContractsScope, charge: ChargeKey, change: FailureChange, actorId: string): Promise<void>;
  /** A cobrança à mão que as tarefas do mês perguntam se é a dele. */
  questionOf(tx: Tx, scope: ContractsScope, charge: ChargeKey): Promise<HandCharge | null>;
}

/** Para onde a tarefa leva: a venda, ou a conta a receber. */
export type ChargeLink = { kind: 'venda' | 'titulo'; id: string };
export type ChargeKey = { contractId: string; competence: string };
/**
 * O texto entra no fim da tarefa, no lugar do que o sistema dizia antes (`advice` ou a mudança anterior); o que a pessoa escreveu fica. A
 * pergunta só dura até a mudança seguinte.
 */
export interface FailureChange {
  status: 'open' | 'completed';
  text: string;
  set?: { releasedOn?: string; heldOn?: string; charge?: ChargeLink; question?: HandCharge };
  drop?: ReadonlyArray<'releasedOn' | 'charge'>;
  /** O conselho da espera continua valendo, depois do texto. */
  keepAdvice?: true;
  /** Só as tarefas fechadas por esta cobrança. Sem ele, só as que ainda não fecharam. */
  closedBy?: string;
}
export type WaitKey = ChargeKey & { code: string };
export type WaitPatch = Partial<Pick<ChargeWait, 'billingDueDate'>> & { advice: string };

const waitNoticeId = (scope: ContractsScope, wait: WaitKey): string => contractNoticeId(scope, { kind: 'cobranca_falhou', ...wait });

function waitIds(scope: ContractsScope, contractId: string, competence: string): string[] {
  return lastMonths(competence, WAIT_MONTHS).flatMap((month) => WAIT_CODES.map((code) => waitNoticeId(scope, { code, contractId, competence: month })));
}

/**
 * A "caixa de notificações existente" é a de Tarefas (`workspace_records`, recurso `tasks`): não há
 * central de avisos própria nesta fase (Topbar, F1-B4). A tarefa nasce aberta, do dono do contrato,
 * com o tipo `contrato_aviso`; nada de nome, documento ou valor do cliente além do número do contrato.
 */
export class WorkspaceTaskNotices implements ContractNoticePort<DatabaseTransaction> {
  async notify(tx: DatabaseTransaction, scope: ContractsScope, notice: ContractNotice): Promise<boolean> {
    const id = contractNoticeId(scope, notice);
    const now = new Date();
    const data = {
      type: 'contrato_aviso',
      kind: notice.kind,
      title: notice.title,
      description: notice.message,
      status: 'open',
      priority: ['cobranca_falhou', 'proxima_cobranca_acertada', 'nota_travada', 'estoque_sem_baixa'].includes(notice.kind) ? 'alta' : 'media',
      source: 'contratos',
      ownerId: notice.ownerId,
      contractId: notice.contractId,
      contractNumber: notice.contractNumber,
      competence: notice.competence,
      ...(notice.code ? { code: notice.code } : {}),
      ...(notice.advice ? { advice: notice.advice } : {}),
    };
    const result = await tx.execute(sql`
      INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at)
      VALUES (${id}::uuid, ${scope.tenantId}, ${scope.companyId}, 'tasks', ${JSON.stringify(data)}::jsonb,
              ${RECURRING_BILLING_ACTOR}, ${RECURRING_BILLING_ACTOR}, ${now}, ${now})
      ON CONFLICT (id) DO NOTHING
      RETURNING id
    `);
    return result.rows.length === 1;
  }

  async waits(tx: DatabaseTransaction, scope: ContractsScope, contractId: string, competence: string): Promise<ChargeWait[]> {
    // Tarefa apagada ou concluída continua valendo: a espera aconteceu.
    const { rows } = await tx.execute(sql`
      SELECT data->>'code' AS code, data->>'competence' AS competence, data->>'billingDueDate' AS due_date, COALESCE(data->>'heldOn', data->>'releasedOn') AS released_on
        FROM public.workspace_records
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND resource = 'tasks'
         AND id = ANY (${`{${waitIds(scope, contractId, competence).join(',')}}`}::uuid[]) AND data->>'advice' IS NOT NULL
    `);
    return (rows as Array<{ code: string; competence: string; due_date: string | null; released_on: string | null }>).map((row) => ({
      code: row.code, competence: row.competence, ...(row.due_date === null ? {} : { billingDueDate: row.due_date }), ...(row.released_on === null ? {} : { releasedOn: row.released_on }),
    }));
  }

  async updateWait(tx: DatabaseTransaction, scope: ContractsScope, wait: WaitKey, patch: WaitPatch, actorId: string): Promise<boolean> {
    const result = await tx.execute(sql`
      UPDATE public.workspace_records
         SET data = data || ${JSON.stringify(patch)}::jsonb
               || pg_catalog.jsonb_build_object('description', pg_catalog.replace(data->>'description', data->>'advice', ${patch.advice}::text)),
             updated_by = ${actorId}, updated_at = ${new Date()}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND resource = 'tasks' AND id = ${waitNoticeId(scope, wait)}::uuid
         AND data->>'advice' <> ${patch.advice}::text
      RETURNING id
    `);
    return result.rows.length === 1;
  }

  async failedSince(tx: DatabaseTransaction, scope: ContractsScope, charge: ChargeKey): Promise<string | null> {
    // Tarefa apagada ou já concluída também conta: a cobrança não saiu naquele dia.
    const { rows } = await tx.execute(sql`SELECT pg_catalog.min(created_at)::text AS since FROM public.workspace_records WHERE ${failuresOf(scope, charge)}`);
    return (rows[0] as { since: string | null } | undefined)?.since ?? null;
  }

  async writeFailures(tx: DatabaseTransaction, scope: ContractsScope, charge: ChargeKey, { status, text, set, drop = [], keepAdvice, closedBy }: FailureChange, actorId: string): Promise<void> {
    const question = set?.question?.id ?? null;
    const unchanged = set?.heldOn === undefined;
    // A tarefa com pergunta volta a aparecer se a pessoa a apagou ou concluiu sem responder; a mesma pergunta não é gravada de novo.
    await tx.execute(sql`
      UPDATE public.workspace_records
         SET data = (data - ${`{question,${drop.join(',')}}`.replace(',}', '}')}::text[]) || ${JSON.stringify({ ...set, status, outcome: text })}::jsonb
               || pg_catalog.jsonb_build_object('description', pg_catalog.concat_ws(' ', pg_catalog.btrim(pg_catalog.replace(pg_catalog.replace(
                    data->>'description', COALESCE(data->>'outcome', ''), ''), COALESCE(data->>'advice', ''), '')), ${text}::text, CASE WHEN ${keepAdvice === true} THEN data->>'advice' END)),
             deleted_at = CASE WHEN ${question}::text IS NULL THEN deleted_at END, updated_by = ${actorId}, updated_at = ${new Date()}
       WHERE ${failuresOf(scope, charge)} AND CASE WHEN ${closedBy ?? null}::text IS NULL THEN data->>'releasedOn' IS NULL ELSE data->'charge'->>'id' = ${closedBy ?? null} END
         AND NOT (${question}::text IS NOT NULL AND ${unchanged} AND COALESCE(data->'question'->>'id' = ${question}, false) AND data->>'status' = 'open' AND deleted_at IS NULL)
    `);
  }

  async questionOf(tx: DatabaseTransaction, scope: ContractsScope, charge: ChargeKey): Promise<HandCharge | null> {
    const { rows } = await tx.execute(sql`SELECT data->'question' AS question FROM public.workspace_records WHERE ${failuresOf(scope, charge)} AND data->'question' IS NOT NULL LIMIT 1`);
    return (rows[0] as { question: HandCharge } | undefined)?.question ?? null;
  }
}

const failuresOf = (scope: ContractsScope, charge: ChargeKey) => sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND resource = 'tasks'
  AND data->>'type' = 'contrato_aviso' AND data->>'kind' = 'cobranca_falhou' AND data->>'contractId' = ${charge.contractId} AND data->>'competence' = ${charge.competence}`;

/** Memória (testes): mesma regra de "um aviso por id". */
export class InMemoryContractNotices implements ContractNoticePort<unknown> {
  readonly notices: Array<ContractNotice & Omit<ChargeWait, 'competence' | 'code'> & { id: string; scope: ContractsScope; status?: FailureChange['status']; outcome?: string } & NonNullable<FailureChange['set']>> = [];

  async notify(_tx: unknown, scope: ContractsScope, notice: ContractNotice): Promise<boolean> {
    const id = contractNoticeId(scope, notice);
    if (this.notices.some((entry) => entry.id === id)) return false;
    this.notices.push({ ...notice, id, scope: { ...scope } });
    return true;
  }

  async waits(_tx: unknown, scope: ContractsScope, contractId: string, competence: string): Promise<ChargeWait[]> {
    const ids = new Set(waitIds(scope, contractId, competence));
    return this.notices.filter((entry) => ids.has(entry.id) && entry.advice).map((entry) => {
      const releasedOn = entry.heldOn ?? entry.releasedOn;
      return { code: entry.code!, competence: entry.competence, ...(entry.billingDueDate === undefined ? {} : { billingDueDate: entry.billingDueDate }), ...(releasedOn === undefined ? {} : { releasedOn }) };
    });
  }

  async updateWait(_tx: unknown, scope: ContractsScope, wait: WaitKey, patch: WaitPatch): Promise<boolean> {
    const entry = this.notices.find((item) => item.id === waitNoticeId(scope, wait));
    if (!entry?.advice || entry.advice === patch.advice) return false;
    Object.assign(entry, patch, { message: entry.message.replace(entry.advice, patch.advice) });
    return true;
  }

  private failuresOf(charge: ChargeKey) {
    return this.notices.filter((entry) => entry.kind === 'cobranca_falhou' && entry.contractId === charge.contractId && entry.competence === charge.competence);
  }

  async failedSince(_tx: unknown, _scope: ContractsScope, charge: ChargeKey): Promise<string | null> {
    return this.failuresOf(charge).length > 0 ? '2000-01-01T00:00:00Z' : null;
  }

  async writeFailures(_tx: unknown, _scope: ContractsScope, charge: ChargeKey, { status, text, set, drop = [], keepAdvice, closedBy }: FailureChange): Promise<void> {
    for (const entry of this.failuresOf(charge)) {
      if (closedBy === undefined ? entry.releasedOn !== undefined : entry.charge?.id !== closedBy) continue;
      if (set?.question && set.heldOn === undefined && entry.question?.id === set.question.id && entry.status === 'open') continue;
      const kept = entry.message.replace(entry.outcome ?? '', '').replace(entry.advice ?? '', '').trim();
      for (const key of ['question', ...drop] as const) delete entry[key];
      Object.assign(entry, set, { status, outcome: text, message: [kept, text, ...(keepAdvice && entry.advice ? [entry.advice] : [])].join(' ') });
    }
  }

  async questionOf(_tx: unknown, _scope: ContractsScope, charge: ChargeKey): Promise<HandCharge | null> {
    return this.failuresOf(charge).find((entry) => entry.question)?.question ?? null;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Trava da linha do reajuste (decisão da pessoa × aplicação do gerador)
 * ---------------------------------------------------------------------------------------------- */

export interface AdjustmentLocks<Tx> {
  /** Trava (FOR UPDATE) o reajuste do contrato pelo id ou pela competência, na transação de quem chama. */
  lock(tx: Tx, scope: ContractsScope, contractId: string, target: { id: string } | { competence: string }): Promise<void>;
}

export const postgresAdjustmentLocks: AdjustmentLocks<DatabaseTransaction> = {
  async lock(tx, scope, contractId, target) {
    if (!isUuid(contractId) || ('id' in target && !isUuid(target.id))) return;
    await tx.execute(sql`
      SELECT id FROM public.sales_contract_adjustments
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND contract_id = ${contractId}::uuid
         AND ${'id' in target ? sql`id = ${target.id}::uuid` : sql`competence = ${target.competence}`}
       FOR UPDATE
    `);
  },
};

/** Memória: as transações já rodam em série (como as travas de linha). */
export const inMemoryAdjustmentLocks: AdjustmentLocks<unknown> = { lock: async () => undefined };

/* ------------------------------------------------------------------------------------------------
 * Serviço das rotas
 * ---------------------------------------------------------------------------------------------- */

export type ContractAdjustmentApiErrorCode = 'CONTRACT_ADJUSTMENT_NOT_FOUND' | 'CONTRACT_ADJUSTMENT_NOT_PENDING' | 'CONTRACT_AMOUNT_INVALID';

const ADJUSTMENT_MESSAGES: Record<ContractAdjustmentApiErrorCode, string> = {
  CONTRACT_ADJUSTMENT_NOT_FOUND: 'Reajuste não encontrado neste contrato. Atualize a tela e tente de novo.',
  CONTRACT_ADJUSTMENT_NOT_PENDING: 'Este reajuste já foi decidido (aplicado, recusado ou adiado) e não muda mais. Atualize a tela para ver a situação.',
  CONTRACT_AMOUNT_INVALID: 'Com esse percentual o valor do contrato fica inválido. Confira o percentual e tente de novo.',
};

/** `{ code, message }` com status HTTP; o tratador de erros da API devolve como veio. */
export class ContractAdjustmentApiError extends Error {
  readonly expose = true;

  constructor(readonly statusCode: number, readonly code: ContractAdjustmentApiErrorCode) {
    super(ADJUSTMENT_MESSAGES[code]);
    this.name = 'ContractAdjustmentApiError';
  }
}

/** FIX-REV-D: as versões lidas do contrato e do reajuste (mudar o percentual não muda a versão do contrato). */
export interface AdjustmentVersions extends ContractVersion { adjustmentVersion?: string }

function adjustmentChanged(record: ContractAdjustmentRecord): ContractApiError {
  const now = record.accumulatedPercent === undefined ? '' : ` Agora está em ${percentLabel(record.accumulatedPercent)}${record.afterCents === undefined ? '' : ` (a cobrança passa a ${formatBRL(record.afterCents)})`}.`;
  return new ContractApiError(409, 'CONTRACT_CHANGED',
    `Este reajuste mudou depois que você abriu a tela.${now} Nada foi gravado. Confira o percentual atual e salve de novo se ainda quiser a mudança.`,
    { adjustment: { version: record.version, status: record.status, accumulatedPercent: record.accumulatedPercent ?? null, afterCents: record.afterCents ?? null } });
}

export type ContractAdjustmentServiceOptions<Tx> = {
  store: ContractsStore<Tx>;
  locks: AdjustmentLocks<Tx>;
  /** Instante da decisão. */
  now?: () => Date;
};

/**
 * Listar, recusar e editar o percentual de um reajuste. Recusar/editar só enquanto `proposto`: a
 * situação é reconferida com a linha travada (o gerador aplicando ao mesmo tempo trava a mesma
 * linha), e a decisão grava a trilha na mesma transação.
 */
export class ContractAdjustmentService<Tx = unknown> {
  private readonly store: ContractsStore<Tx>;
  private readonly locks: AdjustmentLocks<Tx>;
  private readonly now: () => Date;

  constructor(options: ContractAdjustmentServiceOptions<Tx>) {
    this.store = options.store;
    this.locks = options.locks;
    this.now = options.now ?? (() => new Date());
  }

  /** Cada reajuste do contrato; o adiado leva o motivo (`deferReason`) quando dá para saber. */
  async list(context: ContractsContext, contractId: string): Promise<Array<ContractAdjustmentRecord & { deferReason?: AdjustmentDeferReason }>> {
    const contract = await this.contract(context, contractId, 'view');
    return (await this.store.repository.listAdjustments(context.scope, contract.id)).map((record) => {
      const deferReason = adjustmentDeferReason(record);
      return deferReason === undefined ? record : { ...record, deferReason };
    });
  }

  reject(context: ContractsContext, contractId: string, adjustmentId: string, versions: AdjustmentVersions = {}): Promise<ContractAdjustmentRecord> {
    return this.decide(context, contractId, adjustmentId, versions, 'contract.adjustment.reject', () => ({
      patch: { status: 'recusado', decidedBy: context.actorId, decidedAt: this.now().toISOString() },
      summary: (contract, record) => `Contrato nº ${contract.number}: reajuste de ${monthLabel(record.competence)} recusado (cobra o valor atual)`,
    }));
  }

  /** O percentual é o preço das próximas cobranças: exige as duas versões. */
  async edit(context: ContractsContext, contractId: string, adjustmentId: string, input: AdjustmentVersions & { percentBp: number }): Promise<ContractAdjustmentRecord> {
    await this.contract(context, contractId, 'edit');
    // Percentual negativo baixa o preço das próximas cobranças: é desconto, e soma com o que o contrato já tem desde o preço de origem.
    const limitBp = input.percentBp < 0 && context.canApproveDiscount !== true ? await this.store.maxDiscountBp(context.scope) : null;
    return this.decide(context, contractId, adjustmentId, input, 'contract.adjustment.edit', (contract) => {
      requireVersions({ version: input.version, adjustmentVersion: input.adjustmentVersion });
      const percent = bpToPercentText(input.percentBp);
      let afterCents: number;
      try {
        const repriced = repriceContract(contract, percent);
        if (limitBp !== null && (-input.percentBp > limitBp || discountSinceOrigin(repriced, contract, limitBp))) throw discountApprovalRequired(limitBp);
        afterCents = repriced.amountCents;
      } catch (error) {
        if (error instanceof MoneyError || error instanceof SalesError) throw new ContractAdjustmentApiError(422, 'CONTRACT_AMOUNT_INVALID');
        throw error;
      }
      return {
        patch: { accumulatedPercent: percent, afterCents, note: `Percentual editado para ${percentLabel(percent)} por ${context.actorId}` },
        summary: (current, record) => `Contrato nº ${current.number}: reajuste de ${monthLabel(record.competence)} editado para ${percentLabel(percent)}`,
      };
    });
  }

  private async decide(
    context: ContractsContext,
    contractId: string,
    adjustmentId: string,
    versions: AdjustmentVersions,
    action: string,
    plan: (contract: RecurringContract) => { patch: ContractAdjustmentPatch; summary: (contract: RecurringContract, record: ContractAdjustmentRecord) => string },
  ): Promise<ContractAdjustmentRecord> {
    const { scope, actorId } = context;
    const { id } = await this.contract(context, contractId, 'edit');
    const seen = await this.pending(scope, id, adjustmentId);
    return this.store.transaction(scope, async (tx) => {
      // Mesma ordem do gerador: o reajuste, depois o contrato. Com os dois travados, o valor é calculado sobre o que vale agora.
      await this.locks.lock(tx, scope, id, { id: seen.id });
      const current = await this.pending(scope, id, adjustmentId, tx);
      const contract = await this.store.repository.lock(tx, scope, id);
      context.authorize(contract.ownerId, 'edit');
      const { patch, summary } = plan(contract);
      assertVersion(contract, versions.version, actorId);
      if (versions.adjustmentVersion !== undefined && versions.adjustmentVersion !== current.version) throw adjustmentChanged(current);
      const updated = await this.store.repository.updateAdjustment(tx, scope, current.id, patch, actorId);
      await context.audit({
        action,
        resource: 'sales_contracts',
        recordId: contract.id,
        summary: summary(contract, current),
        before: snapshot(current),
        after: snapshot(updated),
        scope,
      }, this.store.auditTransaction(tx));
      return updated;
    });
  }

  private async contract(context: ContractsContext, contractId: string, action: 'view' | 'edit'): Promise<RecurringContract> {
    const contract = await this.store.repository.get(context.scope, contractId);
    if (!contract) throw contractNotFound();
    context.authorize(contract.ownerId, action);
    return contract;
  }

  /** O reajuste do contrato, ainda `proposto`; senão 404 (não é deste contrato) ou 409 (já decidido). */
  private async pending(scope: ContractsScope, contractId: string, adjustmentId: string, tx?: Tx): Promise<ContractAdjustmentRecord> {
    const records = isUuid(adjustmentId) ? await this.store.repository.listAdjustments(scope, contractId, tx) : [];
    const record = records.find((candidate) => candidate.id === adjustmentId.toLowerCase());
    if (!record) throw new ContractAdjustmentApiError(404, 'CONTRACT_ADJUSTMENT_NOT_FOUND');
    if (record.status !== 'proposto') throw new ContractAdjustmentApiError(409, 'CONTRACT_ADJUSTMENT_NOT_PENDING');
    return record;
  }
}

/** O que vai para a trilha: competência, situação, percentual e valores (centavos). */
export function snapshot(record: ContractAdjustmentRecord): Record<string, unknown> {
  return Object.fromEntries(Object.entries({
    competence: record.competence,
    status: record.status,
    mode: record.mode,
    index: record.index,
    accumulatedPercent: record.accumulatedPercent,
    beforeCents: record.beforeCents,
    afterCents: record.afterCents,
    decidedBy: record.decidedBy,
    note: record.note,
  }).filter(([, value]) => value !== undefined));
}
