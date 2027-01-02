/**
 * A cobrança que a pessoa fez à mão enquanto a do contrato não saía. Com a tarefa "Cobrança não gerada" aberta, uma venda ou uma conta a
 * receber do mesmo cliente e do mesmo valor, criada depois dela, PODE ser a cobrança do mês: o contrato espera, e a tarefa pergunta. Cliente e
 * valor iguais nunca fecham o mês; só a resposta da pessoa, ou a venda que traz o próprio contrato (`contract_id`), no valor dele.
 *
 * A resposta fica em `sales_contract_hand_charges` e na trilha. Cada venda ou conta vale por um mês de um contrato (índices únicos no banco).
 * Cancelada a venda ou a conta ligada, a rotina seguinte reabre o mês: o contrato volta a essa data e a tarefa volta a ficar aberta.
 */
import { sql } from 'drizzle-orm';

import { businessDateOf } from '../../../shared/src/business-date.js';
import { formatBRL } from '../../../shared/src/money.js';
import { DEFAULT_PRICE_TAX_MODE } from '../../../shared/src/price-tax.js';
import { adjustmentDue, billingDates, competenceOf } from '../../../shared/src/recurrence.js';
import { addDays } from '../sales/sales-totals.js';
import { adjustmentPendingFor, monthLabel } from './adjustment.service.js';
import { ContractApiError, contractAmountCents, contractNotFound, contractsTimeZoneOf } from './contracts.service.js';
import { dateLabel } from './waiting-charge.js';

import type { PriceTaxMode } from '../../../shared/src/price-tax.js';
import type { AuditEvent } from '../audit-trail/index.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { AdjustmentLocks, ChargeKey, ChargeLink, ContractNoticePort } from './adjustment.service.js';
import type { ContractsScope } from './contracts.repository.js';
import type { ContractsContext, ContractsStore } from './contracts.service.js';
import type { ContractPatch, RecurringContract } from './contracts.types.js';

export interface HandCharge extends ChargeLink {
  /** Só na venda. */
  number?: number;
  amountCents: number;
  /** Emissão da venda ou competência da conta. */
  date: string;
}

/** O preço combinado no dia em que o mês ficou à espera: itens, desconto e modo do preço. É por ele, sempre, que o mês é cobrado. */
export type HeldTerms = Pick<RecurringContract, 'items' | 'discount'> & { priceTaxMode: PriceTaxMode };
/** O mês que espera a resposta. O contrato já seguiu para a data seguinte. */
export interface HeldMonth extends ChargeKey { id: string; dueDate: string; heldOn: string; terms: HeldTerms }

export interface LinkedHandCharge extends ChargeKey { id: string; dueDate: string; charge: ChargeLink & { number?: number } }

export interface HandChargeStore<Tx> {
  /** A cobrança à mão que pode ser a deste mês, ainda sem resposta. `explicit`: ela traz o próprio contrato. */
  find(tx: Tx, scope: ContractsScope, input: ChargeKey & { partyId: string; amountsCents: readonly number[]; since: string }): Promise<(HandCharge & { explicit: boolean }) | null>;
  /** A venda ou a conta passa a valer por este mês. `null` = cancelada, de outro cliente ou já ligada a outro mês. Trava a linha dela. */
  claim(tx: Tx, scope: ContractsScope, input: ChargeKey & { partyId: string; dueDate: string; charge: ChargeLink }, actorId: string): Promise<{ number?: number } | null>;
  /** A pessoa disse que é outra coisa: não pergunta de novo por ela neste mês. */
  refuse(tx: Tx, scope: ContractsScope, input: ChargeKey & { dueDate: string; charge: ChargeLink }, actorId: string): Promise<void>;
  /** O mês tem cobrança à mão ligada? Já teve uma que foi cancelada? */
  monthOf(tx: Tx, scope: ContractsScope, charge: ChargeKey): Promise<{ linked: boolean; reopened: boolean }>;
  /** As ligadas cuja venda ou conta foi cancelada e o mês ainda não reabriu. */
  cancelled(tx: Tx, scope: ContractsScope): Promise<LinkedHandCharge[]>;
  /** `false` = outra execução já reabriu. */
  reopen(tx: Tx, scope: ContractsScope, id: string): Promise<boolean>;
  /** O mês fica à espera da resposta. `false` = já estava. */
  hold(tx: Tx, scope: ContractsScope, month: Omit<HeldMonth, 'id'>, actorId: string): Promise<boolean>;
  /** Os meses que ainda esperam: os da empresa, ou o informado. */
  held(tx: Tx, scope: ContractsScope, charge?: ChargeKey): Promise<HeldMonth[]>;
  /** A cobrança à mão do mês que esperou foi cancelada: ele volta a esperar, com o preço guardado. `false` = o mês nunca esperou. */
  holdAgain(tx: Tx, scope: ContractsScope, charge: ChargeKey): Promise<boolean>;
  /** O mês foi resolvido. `false` = outra execução já resolveu. */
  release(tx: Tx, scope: ContractsScope, id: string): Promise<boolean>;
}

const madeByHand = (charge: ChargeLink & { number?: number }): string => (charge.kind === 'venda' ? `a venda nº ${charge.number ?? ''}, feita à mão,` : 'a conta a receber lançada à mão');

/** O que a tarefa pergunta. */
export const handChargeQuestion = (competence: string, { kind, number, amountCents, date }: HandCharge): string => `É a cobrança deste mês? Há ${kind === 'venda' ? `a venda nº ${number ?? ''}` : 'uma conta a receber'} de `
  + `${formatBRL(amountCents)}, de ${dateLabel(date)}, para o mesmo cliente. O contrato não cobra ${monthLabel(competence)} enquanto você não responder aqui; os outros meses seguem sendo cobrados.`;

/** O contrato na data seguinte à que foi cobrada, ou encerrado, se era a última. */
export function advanceOf(contract: RecurringContract, billingsGenerated: number): { nextDate: string | undefined; patch: ContractPatch } {
  const dueDate = contract.nextBillingDate!;
  const [nextDate] = billingDates({ ...contract.billing, dayOfMonth: contract.billing.dayOfMonth!, alreadyGenerated: billingsGenerated }, addDays(dueDate, 1), 1);
  return { nextDate, patch: { billingsGenerated, nextBillingDate: nextDate ?? null, ...(nextDate ? {} : { status: 'encerrado' as const, endedOn: dueDate }) } };
}

export interface HandChargeDependencies<Tx> { store: ContractsStore<Tx>; locks: AdjustmentLocks<Tx>; notices: ContractNoticePort<Tx>; handCharges: HandChargeStore<Tx> }
type AuditWriter<Tx> = (event: AuditEvent, transaction: ReturnType<ContractsStore<Tx>['auditTransaction']>) => Promise<void>;

/** O contrato não cobrou este mês: o reajuste previsto para ele fica para a próxima cobrança. */
async function deferAdjustment<Tx>({ store, locks }: Pick<HandChargeDependencies<Tx>, 'store' | 'locks'>, tx: Tx, scope: ContractsScope, contract: RecurringContract, note: string,
  { now, actorId }: { now: Date; actorId: string }): Promise<boolean> {
  const competence = competenceOf(contract.nextBillingDate!);
  const records = await store.repository.listAdjustments(scope, contract.id, tx);
  if (adjustmentPendingFor(contract, competence, records, (value) => adjustmentDue(contract, value)) === null) return false;
  await locks.lock(tx, scope, contract.id, { competence });
  const current = (await store.repository.listAdjustments(scope, contract.id, tx)).find((record) => record.competence === competence);
  if (current?.status === 'proposto') await store.repository.updateAdjustment(tx, scope, current.id, { status: 'adiado', note }, actorId);
  else if (!current) {
    const adjustment = contract.adjustment!;
    await store.repository.insertAdjustmentOnce(tx, scope, { contractId: contract.id, competence, mode: adjustment.mode, ...(adjustment.mode === 'indice' ? { index: adjustment.index } : {}),
      beforeCents: contractAmountCents(contract), status: 'adiado', notifiedAt: now.toISOString(), note }, actorId);
  }
  return true;
}

/** Só o mês em dúvida fica à espera da resposta: o contrato vai para a próxima data. `null` = o mês já esperava. */
export async function holdMonth<Tx>(deps: HandChargeDependencies<Tx>, tx: Tx, scope: ContractsScope, contract: RecurringContract,
  { now, today, actorId, audit }: { now: Date; today: string; actorId: string; audit: AuditWriter<Tx> }): Promise<{ before: RecurringContract; deferred: boolean; nextDate: string | undefined } | null> {
  const { store, handCharges } = deps;
  const dueDate = contract.nextBillingDate!;
  const competence = competenceOf(dueDate);
  if (!await handCharges.hold(tx, scope, { contractId: contract.id, competence, dueDate, heldOn: today,
    terms: { items: contract.items, discount: contract.discount, priceTaxMode: contract.priceTaxMode ?? DEFAULT_PRICE_TAX_MODE } }, actorId)) return null;
  const deferred = await deferAdjustment(deps, tx, scope, contract, 'O mês espera a resposta da tarefa: o reajuste é reavaliado na próxima cobrança do contrato', { now, actorId });
  const { nextDate, patch } = advanceOf(contract, contract.billingsGenerated + 1);
  const { before } = await store.repository.update(tx, scope, contract.id, patch, actorId);
  await audit({
    action: 'contract.billing.hold', resource: 'sales_contracts', recordId: contract.id, scope,
    summary: `Contrato nº ${contract.number}: ${monthLabel(competence)} espera a resposta da tarefa, e o contrato segue`,
    before: { nextBillingDate: dueDate }, after: { competence, nextBillingDate: nextDate ?? null, status: nextDate ? 'ativo' : 'encerrado' },
  }, store.auditTransaction(tx));
  return { before, deferred, nextDate };
}

/**
 * O mês foi cobrado à mão: o contrato vai para a próxima data (o do mês que esperava já foi), sem cobrança nem venda nova, e a tarefa fecha
 * apontando para a dela. `null` = a venda ou a conta não pode mais valer por este mês, e nada foi gravado.
 */
export async function settleByHand<Tx>(deps: HandChargeDependencies<Tx>, tx: Tx, scope: ContractsScope, contract: RecurringContract, charge: ChargeLink,
  { now, today, actorId, audit, held }: { now: Date; today: string; actorId: string; audit: AuditWriter<Tx>; held?: HeldMonth | undefined }): Promise<{ before: RecurringContract; deferred: boolean; nextDate: string | undefined } | null> {
  const { store, notices, handCharges } = deps;
  const dueDate = held?.dueDate ?? contract.nextBillingDate!;
  const competence = competenceOf(dueDate);
  const claimed = await handCharges.claim(tx, scope, { contractId: contract.id, competence, partyId: contract.partyId, dueDate, charge }, actorId);
  if (!claimed) return null;
  let moved: { before: RecurringContract; deferred: boolean; nextDate: string | undefined };
  if (held) {
    if (!await handCharges.release(tx, scope, held.id)) return null;
    moved = { before: contract, deferred: false, nextDate: contract.nextBillingDate };
  } else {
    const deferred = await deferAdjustment(deps, tx, scope, contract, 'O mês foi cobrado à mão: o reajuste é reavaliado na próxima cobrança do contrato', { now, actorId });
    const { nextDate, patch } = advanceOf(contract, contract.billingsGenerated + 1);
    const { before } = await store.repository.update(tx, scope, contract.id, patch, actorId);
    moved = { before, deferred, nextDate };
  }
  const link: ChargeLink = { kind: charge.kind, id: charge.id };
  const made = madeByHand({ ...link, ...claimed });
  await notices.writeFailures(tx, scope, { contractId: contract.id, competence }, { status: 'completed', set: { releasedOn: today, charge: link },
    text: `Resolvido: ${made} vale como a cobrança de ${monthLabel(competence)}, e o contrato não cobra esse mês de novo. Se ela for cancelada, o mês volta a ficar em aberto.` }, actorId);
  await audit({
    action: 'contract.billing.by_hand', resource: 'sales_contracts', recordId: contract.id, scope,
    summary: `Contrato nº ${contract.number}: ${made} vale como a cobrança de ${monthLabel(competence)}`,
    before: { nextBillingDate: contract.nextBillingDate ?? null },
    after: { competence, charge: link, nextBillingDate: moved.nextDate ?? null, ...(held ? {} : { status: moved.nextDate ? 'ativo' : 'encerrado' }) },
  }, store.auditTransaction(tx));
  return moved;
}

/** A pessoa responde a pergunta da tarefa. "É outra coisa": o contrato cobra o mês na rotina seguinte. */
export async function answerHandCharge<Tx>(deps: HandChargeDependencies<Tx> & { now: () => Date }, context: ContractsContext, contractId: string,
  { competence, charge, thisMonth }: { competence: string; charge: ChargeLink; thisMonth: boolean }): Promise<{ contractId: string; competence: string; thisMonth: boolean; nextBillingDate: string | null }> {
  const { store, notices, handCharges } = deps;
  const { scope, actorId } = context;
  const seen = await store.repository.get(scope, contractId);
  if (!seen) throw contractNotFound();
  context.authorize(seen.ownerId, 'edit');
  const now = deps.now();
  const today = businessDateOf(now, await contractsTimeZoneOf(store, scope));
  return store.transaction(scope, async (tx) => {
    // Com o contrato travado: a rotina de cobrança confere a mesma versão, e uma das duas espera a outra.
    const contract = await store.repository.lock(tx, scope, seen.id);
    context.authorize(contract.ownerId, 'edit');
    const key = { contractId: contract.id, competence };
    const asked = await notices.questionOf(tx, scope, key);
    const [held] = await handCharges.held(tx, scope, key);
    // Sem mês à espera, vale a pergunta feita pela versão anterior, que parava o contrato inteiro.
    const dueDate = held?.dueDate ?? (contract.status === 'ativo' ? contract.nextBillingDate : undefined);
    if (!dueDate || competenceOf(dueDate) !== competence || asked?.kind !== charge.kind || asked.id !== charge.id) {
      throw new ContractApiError(409, 'CONTRACT_CHARGE_NOT_WAITING', 'Esta pergunta já foi respondida ou mudou. Atualize a tela e confira a tarefa.');
    }
    if (thisMonth) {
      const settled = await settleByHand(deps, tx, scope, contract, charge, { now, today, actorId, audit: context.audit, held });
      if (!settled) throw new ContractApiError(409, 'CONTRACT_HAND_CHARGE_UNAVAILABLE', 'Esta cobrança foi cancelada ou já vale por outro mês ou contrato. Atualize a tela; o contrato cobra este mês na próxima rotina.');
      return { contractId: contract.id, competence, thisMonth, nextBillingDate: settled.nextDate ?? null };
    }
    await handCharges.refuse(tx, scope, { ...key, dueDate, charge }, actorId);
    const made = madeByHand({ ...charge, ...(asked.number === undefined ? {} : { number: asked.number }) });
    await notices.writeFailures(tx, scope, key, { status: 'open', keepAdvice: true,
      text: `Respondido em ${dateLabel(today)}: ${made} é outra coisa. O contrato cobra ${monthLabel(competence)} na próxima rotina.` }, actorId);
    await context.audit({
      action: 'contract.billing.hand_charge_refused', resource: 'sales_contracts', recordId: contract.id, scope,
      summary: `Contrato nº ${contract.number}: ${made} não é a cobrança de ${monthLabel(competence)}`,
      after: { competence, charge: { kind: charge.kind, id: charge.id } },
    }, store.auditTransaction(tx));
    return { contractId: contract.id, competence, thisMonth, nextBillingDate: contract.nextBillingDate ?? null };
  });
}

/** A venda ou a conta ligada foi cancelada: o mês volta a ficar em aberto. O que esperou a resposta volta a esperar, e o contrato não muda de data. */
export async function reopenCancelledMonth<Tx>({ store, notices, handCharges }: Omit<HandChargeDependencies<Tx>, 'locks'>, scope: ContractsScope, link: LinkedHandCharge,
  { today, actorId, audit }: { today: string; actorId: string; audit: AuditWriter<Tx> }): Promise<void> {
  await store.transaction(scope, async (tx) => {
    const contract = await store.repository.lock(tx, scope, link.contractId);
    if (!await handCharges.reopen(tx, scope, link.id)) return;
    const active = contract.status === 'ativo' && contract.nextBillingDate !== undefined;
    const heldAgain = active && await handCharges.holdAgain(tx, scope, link);
    const nextBillingDate = active && !heldAgain && link.dueDate < contract.nextBillingDate! ? link.dueDate : contract.nextBillingDate;
    if (active && !heldAgain) {
      await store.repository.update(tx, scope, contract.id, { billingsGenerated: Math.max(0, contract.billingsGenerated - 1),
        ...(nextBillingDate === contract.nextBillingDate ? {} : { nextBillingDate }) }, actorId);
    }
    const month = monthLabel(link.competence);
    const made = madeByHand(link.charge);
    await notices.writeFailures(tx, scope, link, { status: 'open', closedBy: link.charge.id, drop: ['releasedOn', 'charge'],
      text: `Em ${dateLabel(today)}, ${made} foi cancelada, e ${month} voltou a ficar em aberto. ${active ? 'O contrato cobra esse mês sozinho.'
        : 'O contrato não está ativo e não cobra sozinho: se esse mês deve ser cobrado, faça uma venda.'}` }, actorId);
    await audit({
      action: 'contract.billing.hand_charge_cancelled', resource: 'sales_contracts', recordId: contract.id, scope,
      summary: `Contrato nº ${contract.number}: ${made} foi cancelada; ${month} voltou a ficar em aberto`,
      before: { nextBillingDate: contract.nextBillingDate ?? null },
      after: { competence: link.competence, charge: { kind: link.charge.kind, id: link.charge.id }, nextBillingDate: nextBillingDate ?? null },
    }, store.auditTransaction(tx));
  });
}

const targetColumns = ({ kind, id }: ChargeLink) => sql`${kind === 'venda' ? id : null}::uuid, ${kind === 'titulo' ? id : null}::uuid`;
const ofMonth = (scope: ContractsScope, { contractId, competence }: ChargeKey) => sql`h.tenant_id = ${scope.tenantId} AND h.company_id = ${scope.companyId} AND h.contract_id = ${contractId}::uuid AND h.competence = ${competence}`;

export const postgresHandCharges: HandChargeStore<DatabaseTransaction> = {
  async find(tx, scope, { contractId, competence, partyId, amountsCents, since }) {
    const amounts = sql`ANY (${`{${amountsCents.join(',')}}`}::bigint[])`;
    const result = await tx.execute(sql`
      WITH feitas AS (
        SELECT 'venda' AS kind, d.id, d.number, (d.total * 100)::bigint AS cents, d.issue_date AS day, d.created_at, d.contract_id IS NOT NULL AS explicit FROM public.sales_documents AS d
         WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.party_id = ${partyId}::uuid AND d.kind = 'venda' AND d.status = 'confirmada'
           AND (d.contract_id IS NULL OR d.contract_id = ${contractId}::uuid) AND d.origin <> 'contrato' AND d.deleted_at IS NULL AND NOT d.is_demo AND d.created_at >= ${since}::timestamptz AND (d.total * 100)::bigint = ${amounts}
        UNION ALL
        SELECT 'titulo', f.id, NULL, f.total_cents, f.competence_date, f.created_at, false FROM public.fin_documents AS f
         WHERE f.tenant_id = ${scope.tenantId} AND f.company_id = ${scope.companyId} AND f.party_id = ${partyId}::uuid AND f.direction = 'receber' AND f.status <> 'cancelado'
           AND f.origin IN ('manual', 'agente') AND f.created_at >= ${since}::timestamptz AND f.total_cents = ${amounts}
      )
      SELECT kind, id::text AS id, number, cents::text AS cents, day::text AS day, explicit FROM feitas
       WHERE NOT EXISTS (SELECT 1 FROM public.sales_contract_hand_charges AS h
         WHERE h.tenant_id = ${scope.tenantId} AND h.company_id = ${scope.companyId} AND feitas.id = COALESCE(h.sales_document_id, h.fin_document_id)
           AND CASE WHEN h.this_month THEN h.reopened_at IS NULL ELSE h.contract_id = ${contractId}::uuid AND h.competence = ${competence} END)
       ORDER BY explicit DESC, created_at, id LIMIT 1
    `);
    const row = result.rows[0] as { kind: ChargeLink['kind']; id: string; number: string | number | null; cents: string; day: string; explicit: boolean } | undefined;
    return row ? { kind: row.kind, id: row.id, ...(row.number === null ? {} : { number: Number(row.number) }), amountCents: Number(row.cents), date: row.day, explicit: row.explicit } : null;
  },

  async claim(tx, scope, { contractId, competence, partyId, dueDate, charge }, actorId) {
    // A mesma trava do cancelamento: ou ele vê a ligação na rotina seguinte, ou aqui já se vê o cancelamento.
    const held = (await tx.execute(charge.kind === 'venda'
      ? sql`SELECT number FROM public.sales_documents WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${charge.id}::uuid AND party_id = ${partyId}::uuid
          AND kind = 'venda' AND status = 'confirmada' AND deleted_at IS NULL FOR UPDATE`
      : sql`SELECT NULL AS number FROM public.fin_documents WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${charge.id}::uuid AND party_id = ${partyId}::uuid
          AND direction = 'receber' AND status <> 'cancelado' FOR UPDATE`)).rows[0] as { number: string | number | null } | undefined;
    if (!held) return null;
    const { rows } = await tx.execute(sql`
      INSERT INTO public.sales_contract_hand_charges (tenant_id, company_id, contract_id, competence, due_date, sales_document_id, fin_document_id, this_month, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${contractId}::uuid, ${competence}, ${dueDate}::date, ${targetColumns(charge)}, true, ${actorId})
      ON CONFLICT DO NOTHING RETURNING id`);
    return rows.length === 0 ? null : held.number === null ? {} : { number: Number(held.number) };
  },

  async refuse(tx, scope, { contractId, competence, dueDate, charge }, actorId) {
    await tx.execute(sql`
      INSERT INTO public.sales_contract_hand_charges (tenant_id, company_id, contract_id, competence, due_date, sales_document_id, fin_document_id, this_month, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${contractId}::uuid, ${competence}, ${dueDate}::date, ${targetColumns(charge)}, false, ${actorId})`);
  },

  async monthOf(tx, scope, charge) {
    const { rows } = await tx.execute(sql`SELECT COALESCE(pg_catalog.bool_or(h.reopened_at IS NULL), false) AS linked, COALESCE(pg_catalog.bool_or(h.reopened_at IS NOT NULL), false) AS reopened
      FROM public.sales_contract_hand_charges AS h WHERE ${ofMonth(scope, charge)} AND h.this_month`);
    return rows[0] as { linked: boolean; reopened: boolean };
  },

  async cancelled(tx, scope) {
    const { rows } = await tx.execute(sql`
      SELECT h.id::text AS id, h.contract_id::text AS contract, h.competence, h.due_date::text AS due, h.sales_document_id::text AS sale, h.fin_document_id::text AS title, d.number
        FROM public.sales_contract_hand_charges AS h
        LEFT JOIN public.sales_documents AS d ON d.tenant_id = h.tenant_id AND d.company_id = h.company_id AND d.id = h.sales_document_id
        LEFT JOIN public.fin_documents AS f ON f.tenant_id = h.tenant_id AND f.company_id = h.company_id AND f.id = h.fin_document_id
       WHERE h.tenant_id = ${scope.tenantId} AND h.company_id = ${scope.companyId} AND h.this_month AND h.reopened_at IS NULL AND (d.status = 'cancelada' OR f.status = 'cancelado')
       ORDER BY h.contract_id, h.competence DESC`);
    return (rows as Array<{ id: string; contract: string; competence: string; due: string; sale: string | null; title: string | null; number: string | number | null }>).map((row) => ({
      id: row.id, contractId: row.contract, competence: row.competence, dueDate: row.due,
      charge: row.sale === null ? { kind: 'titulo', id: row.title! } : { kind: 'venda', id: row.sale, number: Number(row.number) },
    }));
  },

  async reopen(tx, scope, id) {
    const { rows } = await tx.execute(sql`UPDATE public.sales_contract_hand_charges SET reopened_at = pg_catalog.now()
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND this_month AND reopened_at IS NULL RETURNING id`);
    return rows.length === 1;
  },

  async hold(tx, scope, { contractId, competence, dueDate, heldOn, terms }, actorId) {
    const { rows } = await tx.execute(sql`
      INSERT INTO public.sales_contract_held_months (tenant_id, company_id, contract_id, competence, due_date, held_on, terms, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${contractId}::uuid, ${competence}, ${dueDate}::date, ${heldOn}::date, ${JSON.stringify(terms)}::jsonb, ${actorId})
      ON CONFLICT DO NOTHING RETURNING id`);
    return rows.length === 1;
  },

  async held(tx, scope, charge) {
    const { rows } = await tx.execute(sql`
      SELECT h.id::text AS id, h.contract_id::text AS "contractId", h.competence, h.due_date::text AS "dueDate", h.held_on::text AS "heldOn", h.terms
        FROM public.sales_contract_held_months AS h
       WHERE ${charge ? ofMonth(scope, charge) : sql`h.tenant_id = ${scope.tenantId} AND h.company_id = ${scope.companyId}`} AND h.released_at IS NULL
       ORDER BY h.competence, h.contract_id`);
    return rows as unknown as HeldMonth[];
  },

  async holdAgain(tx, scope, charge) {
    const { rows } = await tx.execute(sql`UPDATE public.sales_contract_held_months SET released_at = NULL
      WHERE id = (SELECT h.id FROM public.sales_contract_held_months AS h WHERE ${ofMonth(scope, charge)} ORDER BY h.created_at, h.id LIMIT 1) AND released_at IS NOT NULL RETURNING id`);
    return rows.length === 1;
  },

  async release(tx, scope, id) {
    const { rows } = await tx.execute(sql`UPDATE public.sales_contract_held_months SET released_at = pg_catalog.now()
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND released_at IS NULL RETURNING id`);
    return rows.length === 1;
  },
};

/** Memória (testes): as mesmas regras sobre a lista `made`. */
export class InMemoryHandCharges implements HandChargeStore<unknown> {
  made: Array<HandCharge & { contractId?: string; cancelled?: true }> = [];
  readonly answers: Array<LinkedHandCharge & { thisMonth: boolean; reopened?: true }> = [];
  readonly months: Array<HeldMonth & { released?: true }> = [];

  async find(_tx: unknown, _scope: ContractsScope, { contractId, competence, amountsCents }: ChargeKey & { amountsCents: readonly number[] }): Promise<(HandCharge & { explicit: boolean }) | null> {
    const open = this.made.filter((item) => !item.cancelled && amountsCents.includes(item.amountCents) && (item.contractId === undefined || item.contractId === contractId)
      && !this.answers.some((answer) => answer.charge.id === item.id && (answer.thisMonth ? !answer.reopened : answer.contractId === contractId && answer.competence === competence)));
    const found = open.find((item) => item.contractId !== undefined) ?? open[0];
    if (!found) return null;
    const { contractId: own, ...charge } = found;
    return { ...charge, explicit: own !== undefined };
  }

  async claim(_tx: unknown, _scope: ContractsScope, input: ChargeKey & { dueDate: string; charge: ChargeLink }): Promise<{ number?: number } | null> {
    const found = this.made.find((item) => item.id === input.charge.id && !item.cancelled);
    if (!found || this.answers.some((answer) => answer.thisMonth && !answer.reopened && answer.charge.id === found.id)) return null;
    const number = found.number === undefined ? {} : { number: found.number };
    this.answers.push({ ...this.answer(input), charge: { ...input.charge, ...number }, thisMonth: true });
    return number;
  }

  async refuse(_tx: unknown, _scope: ContractsScope, input: ChargeKey & { dueDate: string; charge: ChargeLink }): Promise<void> {
    this.answers.push({ ...this.answer(input), thisMonth: false });
  }

  async monthOf(_tx: unknown, _scope: ContractsScope, { contractId, competence }: ChargeKey): Promise<{ linked: boolean; reopened: boolean }> {
    const own = this.answers.filter((answer) => answer.thisMonth && answer.contractId === contractId && answer.competence === competence);
    return { linked: own.some((answer) => !answer.reopened), reopened: own.some((answer) => answer.reopened === true) };
  }

  async cancelled(): Promise<LinkedHandCharge[]> {
    return this.answers.filter((answer) => answer.thisMonth && !answer.reopened && this.made.some((item) => item.id === answer.charge.id && item.cancelled));
  }

  async reopen(_tx: unknown, _scope: ContractsScope, id: string): Promise<boolean> {
    const answer = this.answers.find((item) => item.id === id && !item.reopened);
    if (answer) answer.reopened = true;
    return answer !== undefined;
  }

  async hold(_tx: unknown, _scope: ContractsScope, month: Omit<HeldMonth, 'id'>): Promise<boolean> {
    if ((await this.held(_tx, _scope, month)).length > 0) return false;
    this.months.push({ ...structuredClone(month), id: `mes-${this.months.length + 1}` });
    return true;
  }

  async held(_tx: unknown, _scope: ContractsScope, charge?: ChargeKey): Promise<HeldMonth[]> {
    return this.months.filter((month) => !month.released && (!charge || (month.contractId === charge.contractId && month.competence === charge.competence)));
  }

  async holdAgain(_tx: unknown, _scope: ContractsScope, { contractId, competence }: ChargeKey): Promise<boolean> {
    const month = this.months.find((item) => item.contractId === contractId && item.competence === competence);
    if (!month?.released) return false;
    delete month.released;
    return true;
  }

  async release(_tx: unknown, _scope: ContractsScope, id: string): Promise<boolean> {
    const month = this.months.find((item) => item.id === id && !item.released);
    if (month) month.released = true;
    return month !== undefined;
  }

  private answer({ contractId, competence, dueDate, charge }: ChargeKey & { dueDate: string; charge: ChargeLink }): LinkedHandCharge {
    return { id: `resposta-${this.answers.length + 1}`, contractId, competence, dueDate, charge };
  }
}
