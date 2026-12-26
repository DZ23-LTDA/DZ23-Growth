import { sql } from 'drizzle-orm';
import { readCompanyTimeZone } from '../../companies/business-time-zone.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { InstallmentStatus } from '../../../../shared/src/finance.js';
import type { ChargePayer } from '../payment-provider.port.js';

/**
 * F3-E6: repositório do Pix Automático (`fin_pix_mandates` e `fin_pix_mandate_notices`, migração
 * 20261203001300) e das leituras de que o pedido e a rotina precisam (contrato com o pagador, parcelas
 * abertas do contrato). Roda na transação de quem chama (já no escopo da empresa: `withTenantScope`); toda
 * leitura filtra pela empresa e o RLS confere de novo. O webhook (E5) acha a empresa do mandato pela
 * função `dz23_private.find_mandate_owner` (SECURITY DEFINER, devolve só tenant/empresa).
 *
 * Estados do mandato: 'criando' (gravado ANTES de chamar o PSP) → 'aguardando_autorizacao' (o id do PSP e
 * o BR Code gravados assim que ele responde) → 'ativa' | 'recusada' | 'cancelada' | 'expirada'; ou
 * 'criando' → 'falhou'. O `createMandate` do PSP NÃO é idempotente (Ruling E2): o id do provedor é gravado
 * antes de qualquer outra tentativa e o mandato com id nunca é pedido de novo.
 */
export const PIX_MANDATE_STATUSES = ['criando', 'aguardando_autorizacao', 'ativa', 'recusada', 'cancelada', 'expirada', 'falhou'] as const;
export type PixMandateStatus = (typeof PIX_MANDATE_STATUSES)[number];
/** Vivos: no máximo um por contrato (índice único parcial). */
export const PIX_MANDATE_LIVE_STATUSES = ['criando', 'aguardando_autorizacao', 'ativa'] as const satisfies readonly PixMandateStatus[];
/** Periodicidades do Pix Automático (API Pix 2.10.0). O contrato "bimestral" não tem equivalente. */
export const PIX_MANDATE_FREQUENCIES = ['semanal', 'mensal', 'trimestral', 'semestral', 'anual'] as const;
export type PixMandateFrequency = (typeof PIX_MANDATE_FREQUENCIES)[number];
/** Avisos da rotina (um por parcela e motivo). */
export const PIX_MANDATE_NOTICE_CODES = ['fora_da_janela', 'acima_do_limite', 'recusado_pelo_psp'] as const;
export type PixMandateNoticeCode = (typeof PIX_MANDATE_NOTICE_CODES)[number];

export interface PixMandateRecord {
  id: string;
  contractId: string;
  partyId: string;
  /** Chave lógica do provedor (hoje só `pix_bcb`, Ruling K1), igual no simulador. */
  provider: string;
  simulated: boolean;
  providerMandateId: string | null;
  status: PixMandateStatus;
  frequency: PixMandateFrequency;
  startDate: string;
  endDate: string | null;
  /** Sempre `null` hoje: o valor fixo travaria o reajuste do contrato (decisão E6). */
  fixedAmountCents: number | null;
  /** Teto do DZ23 (o que o cliente combinou com a empresa). NÃO vai ao PSP (Ruling FIX1). */
  maxAmountCents: number | null;
  authorizationPayload: string | null;
  authorizedAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  cancelledBy: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  outcomeUncertain: boolean;
  attemptedAt: string | null;
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

export type NewPixMandate = Pick<PixMandateRecord, 'id' | 'contractId' | 'partyId' | 'provider' | 'simulated' | 'frequency' | 'startDate' | 'endDate'
  | 'fixedAmountCents' | 'maxAmountCents' | 'idempotencyKey' | 'createdBy'>;

export type PixMandatePatch = Partial<Pick<PixMandateRecord, 'status' | 'providerMandateId' | 'authorizationPayload' | 'authorizedAt' | 'cancelledAt'
  | 'cancelReason' | 'cancelledBy' | 'failureCode' | 'failureMessage' | 'outcomeUncertain' | 'attemptedAt'>> & { updatedBy: string };

/** O contrato visto pelo Pix Automático (pagador do cadastro de pessoas). */
export interface MandateContractContext {
  contractId: string;
  number: number;
  status: 'rascunho' | 'ativo' | 'suspenso' | 'encerrado';
  ownerId: string;
  partyId: string;
  billingFrequency: string;
  startDate: string;
  /** Só no fim por data (`ate_data`); sem fim ou por número de vezes → `null`. */
  endDate: string | null;
  costCenterId: string | null;
  bankAccountId: string | null;
  payer: ChargePayer | null;
}

/** Parcela a receber em aberto de um contrato (para a rotina de agendamento). */
export interface MandateInstallment {
  installmentId: string;
  dueDate: string;
  amountCents: number;
  paidCents: number;
  status: InstallmentStatus;
  createdAt?: string;
}

export interface NewPixMandateNotice {
  id: string;
  mandateId: string;
  installmentId: string;
  code: PixMandateNoticeCode;
  message: string;
  dueDate: string;
  amountCents: number;
  createdBy: string;
}

export interface PixMandateNotice extends NewPixMandateNotice {
  createdAt: string;
}

export type MandateInsertOutcome = 'inserted' | 'duplicate' | 'live_conflict';

export interface PixMandatesRepository<Tx = DatabaseTransaction> {
  /** F3-FUSO: fuso de negócio da empresa; opcional — sem ele, America/Sao_Paulo. */
  businessTimeZone?(tx: Tx, scope: FinanceScope): Promise<string>;
  contractContext(tx: Tx, scope: FinanceScope, contractId: string): Promise<MandateContractContext | null>;
  insert(tx: Tx, scope: FinanceScope, row: NewPixMandate): Promise<MandateInsertOutcome>;
  findById(tx: Tx, scope: FinanceScope, id: string): Promise<PixMandateRecord | null>;
  findByIdempotency(tx: Tx, scope: FinanceScope, createdBy: string, key: string): Promise<PixMandateRecord | null>;
  findByProviderId(tx: Tx, scope: FinanceScope, provider: string, providerMandateId: string): Promise<PixMandateRecord | null>;
  /** O vivo do contrato; sem vivo, o mais recente; sem nenhum, `null`. */
  latestForContract(tx: Tx, scope: FinanceScope, contractId: string): Promise<PixMandateRecord | null>;
  /** `expectedStatus`: só muda se ainda for esse (senão `null`, sem gravar). `attemptedAt` no guard = compare-and-set. */
  update(tx: Tx, scope: FinanceScope, id: string, expectedStatus: PixMandateStatus, patch: PixMandatePatch, guard?: { attemptedAt: string | null }): Promise<PixMandateRecord | null>;
  listActive(tx: Tx, scope: FinanceScope): Promise<PixMandateRecord[]>;
  /** Parcelas a receber abertas/parciais (título ativo) do contrato com vencimento entre `from` e `to` (inclusive). */
  contractInstallments(tx: Tx, scope: FinanceScope, contractId: string, from: string, to: string): Promise<MandateInstallment[]>;
  /** Grava o aviso uma vez por parcela e motivo; `false` quando já existia. */
  insertNotice(tx: Tx, scope: FinanceScope, notice: NewPixMandateNotice): Promise<boolean>;
  listNotices(tx: Tx, scope: FinanceScope, mandateId: string): Promise<PixMandateNotice[]>;
}

/** A empresa do mandato pelo id do provedor (webhook, sem sessão). */
export interface PixMandateOwnerResolver {
  resolveMandateOwner(provider: string, providerMandateId: string): Promise<FinanceScope | null>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isMandateUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const PROVIDER_REF = /^[a-zA-Z0-9]{2,35}$/u;

type PgErrorLike = { code?: string; constraint?: string; cause?: PgErrorLike };
function pgError(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();
const isoOrNull = (value: Date | string | null) => (value === null ? null : iso(value));
const numOrNull = (value: string | number | null) => (value === null ? null : Number(value));

type MandateDbRow = {
  id: string; contract_id: string; party_id: string; provider: string; simulated: boolean; provider_mandate_id: string | null; status: PixMandateStatus;
  frequency: PixMandateFrequency; start_date: string; end_date: string | null; fixed_amount_cents: string | null; max_amount_cents: string | null;
  authorization_payload: string | null; authorized_at: Date | string | null; cancelled_at: Date | string | null; cancel_reason: string | null;
  cancelled_by: string | null; failure_code: string | null; failure_message: string | null; outcome_uncertain: boolean; attempted_at: Date | string | null;
  idempotency_key: string; created_at: Date | string; updated_at: Date | string; created_by: string; updated_by: string | null;
};

const MANDATE_COLUMNS = sql.raw(`m.id, m.contract_id, m.party_id, m.provider, m.simulated, m.provider_mandate_id, m.status, m.frequency,
  m.start_date::text AS start_date, m.end_date::text AS end_date, m.fixed_amount_cents::text AS fixed_amount_cents,
  m.max_amount_cents::text AS max_amount_cents, m.authorization_payload, m.authorized_at, m.cancelled_at, m.cancel_reason, m.cancelled_by,
  m.failure_code, m.failure_message, m.outcome_uncertain, m.attempted_at, m.idempotency_key, m.created_at, m.updated_at, m.created_by, m.updated_by`);

function toMandate(row: MandateDbRow): PixMandateRecord {
  return {
    id: row.id, contractId: row.contract_id, partyId: row.party_id, provider: row.provider, simulated: row.simulated,
    providerMandateId: row.provider_mandate_id, status: row.status, frequency: row.frequency, startDate: row.start_date, endDate: row.end_date,
    fixedAmountCents: numOrNull(row.fixed_amount_cents), maxAmountCents: numOrNull(row.max_amount_cents),
    authorizationPayload: row.authorization_payload, authorizedAt: isoOrNull(row.authorized_at), cancelledAt: isoOrNull(row.cancelled_at),
    cancelReason: row.cancel_reason, cancelledBy: row.cancelled_by, failureCode: row.failure_code, failureMessage: row.failure_message,
    outcomeUncertain: row.outcome_uncertain, attemptedAt: isoOrNull(row.attempted_at), idempotencyKey: row.idempotency_key,
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), createdBy: row.created_by, updatedBy: row.updated_by,
  };
}

const PATCH_COLUMNS: ReadonlyArray<[keyof PixMandatePatch, string, 'text' | 'timestamptz' | 'boolean']> = [
  ['status', 'status', 'text'], ['providerMandateId', 'provider_mandate_id', 'text'], ['authorizationPayload', 'authorization_payload', 'text'],
  ['authorizedAt', 'authorized_at', 'timestamptz'], ['cancelledAt', 'cancelled_at', 'timestamptz'], ['cancelReason', 'cancel_reason', 'text'],
  ['cancelledBy', 'cancelled_by', 'text'], ['failureCode', 'failure_code', 'text'], ['failureMessage', 'failure_message', 'text'],
  ['outcomeUncertain', 'outcome_uncertain', 'boolean'], ['attemptedAt', 'attempted_at', 'timestamptz'], ['updatedBy', 'updated_by', 'text'],
];

/** Pagador do cadastro (endereço de cobrança, senão o primeiro); igual ao da cobrança (E1). */
function payerOf(row: Record<string, unknown>): ChargePayer | null {
  const text = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
  const name = text(row.party_name);
  if (name === null) return null;
  const documentKind = text(row.document_kind);
  const documentValue = text(row.document_value);
  const street = text(row.street); const addressNumber = text(row.address_number); const district = text(row.district);
  const city = text(row.city); const uf = text(row.state); const cep = text(row.postal_code);
  return {
    name,
    document: documentValue && (documentKind === 'cpf' || documentKind === 'cnpj') ? { kind: documentKind, value: documentValue.replace(/\D/gu, '') } : null,
    email: text(row.email),
    phone: text(row.phone),
    address: street && addressNumber && district && city && uf && cep ? { street, number: addressNumber, district, city, uf, cep } : null,
  };
}

export class DrizzlePixMandatesRepository implements PixMandatesRepository<DatabaseTransaction>, PixMandateOwnerResolver {
  businessTimeZone(tx: DatabaseTransaction, scope: FinanceScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  constructor(private readonly database?: DatabaseService) {}

  async resolveMandateOwner(provider: string, providerMandateId: string): Promise<FinanceScope | null> {
    if (!this.database || typeof provider !== 'string' || !PROVIDER_REF.test(providerMandateId ?? '')) return null;
    const result = await this.database.withRlsContext({}, (tx) => tx.execute(sql`
      SELECT tenant_id, company_id FROM dz23_private.find_mandate_owner(${provider}, ${providerMandateId})
    `));
    const row = result.rows[0] as { tenant_id: string; company_id: string } | undefined;
    return row ? { tenantId: row.tenant_id, companyId: row.company_id } : null;
  }

  async contractContext(tx: DatabaseTransaction, scope: FinanceScope, contractId: string): Promise<MandateContractContext | null> {
    if (!isMandateUuid(contractId)) return null;
    const rows = (await tx.execute(sql`
      SELECT c.id, c.number, c.status, c.owner_id, c.party_id, c.billing_frequency, c.start_date::text AS start_date,
             CASE WHEN c.end_mode = 'ate_data' THEN c.end_date::text END AS end_date, c.cost_center_id, c.bank_account_id,
             p.name AS party_name, p.document_kind, p.document_value, p.email, COALESCE(p.mobile, p.phone) AS phone,
             addr.street, addr.number AS address_number, addr.district, addr.city, addr.state, addr.postal_code
        FROM public.sales_contracts AS c
        -- F3-FIX7b (7): pessoa anonimizada (LGPD) não é pagador de mandato novo.
        LEFT JOIN public.parties AS p ON p.tenant_id = c.tenant_id AND p.company_id = c.company_id AND p.id = c.party_id AND p.deleted_at IS NULL
                                     AND p.anonymized_at IS NULL
        LEFT JOIN LATERAL (
          SELECT pa.street, pa.number, pa.district, pa.city, pa.state, pa.postal_code
            FROM public.party_addresses AS pa
           WHERE pa.tenant_id = p.tenant_id AND pa.company_id = p.company_id AND pa.party_id = p.id AND pa.deleted_at IS NULL
           ORDER BY (pa.kind = 'cobranca') DESC, pa.position, pa.created_at
           LIMIT 1) AS addr ON true
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id = ${contractId.toLowerCase()}::uuid AND c.deleted_at IS NULL
       LIMIT 1
    `)).rows as Array<Record<string, unknown>>;
    const row = rows[0];
    if (!row) return null;
    return {
      contractId: String(row.id), number: Number(row.number), status: row.status as MandateContractContext['status'], ownerId: String(row.owner_id),
      partyId: String(row.party_id), billingFrequency: String(row.billing_frequency), startDate: String(row.start_date),
      endDate: (row.end_date as string | null) ?? null, costCenterId: (row.cost_center_id as string | null) ?? null,
      bankAccountId: (row.bank_account_id as string | null) ?? null, payer: payerOf(row),
    };
  }

  async insert(tx: DatabaseTransaction, scope: FinanceScope, row: NewPixMandate): Promise<MandateInsertOutcome> {
    try {
      // SAVEPOINT: a recusa do único não estraga a transação de quem chama.
      await tx.transaction(async (inner) => {
        await inner.execute(sql`
          INSERT INTO public.fin_pix_mandates (id, tenant_id, company_id, contract_id, party_id, provider, simulated, frequency, start_date, end_date,
                                               fixed_amount_cents, max_amount_cents, idempotency_key, created_by)
          VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.contractId}::uuid, ${row.partyId}::uuid, ${row.provider}, ${row.simulated},
                  ${row.frequency}, ${row.startDate}::date, ${row.endDate}::date, ${row.fixedAmountCents}, ${row.maxAmountCents}, ${row.idempotencyKey},
                  ${row.createdBy})
        `);
      });
      return 'inserted';
    } catch (error) {
      const failure = pgError(error);
      if (failure?.code === '23505') return failure.constraint === 'fin_pix_mandates_one_live_per_contract' ? 'live_conflict' : 'duplicate';
      throw error;
    }
  }

  private async one(tx: DatabaseTransaction, scope: FinanceScope, where: ReturnType<typeof sql>, order = sql`m.created_at DESC`): Promise<PixMandateRecord | null> {
    const rows = (await tx.execute(sql`
      SELECT ${MANDATE_COLUMNS} FROM public.fin_pix_mandates AS m
       WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND ${where}
       ORDER BY ${order} LIMIT 1
    `)).rows as MandateDbRow[];
    return rows[0] ? toMandate(rows[0]) : null;
  }

  findById(tx: DatabaseTransaction, scope: FinanceScope, id: string): Promise<PixMandateRecord | null> {
    if (!isMandateUuid(id)) return Promise.resolve(null);
    return this.one(tx, scope, sql`m.id = ${id.toLowerCase()}::uuid`);
  }

  findByIdempotency(tx: DatabaseTransaction, scope: FinanceScope, createdBy: string, key: string): Promise<PixMandateRecord | null> {
    return this.one(tx, scope, sql`m.created_by = ${createdBy} AND m.idempotency_key = ${key}`);
  }

  findByProviderId(tx: DatabaseTransaction, scope: FinanceScope, provider: string, providerMandateId: string): Promise<PixMandateRecord | null> {
    return this.one(tx, scope, sql`m.provider = ${provider} AND m.provider_mandate_id = ${providerMandateId}`);
  }

  latestForContract(tx: DatabaseTransaction, scope: FinanceScope, contractId: string): Promise<PixMandateRecord | null> {
    if (!isMandateUuid(contractId)) return Promise.resolve(null);
    return this.one(tx, scope, sql`m.contract_id = ${contractId.toLowerCase()}::uuid`,
      sql`(m.status IN ('criando', 'aguardando_autorizacao', 'ativa')) DESC, m.created_at DESC, m.id`);
  }

  async update(tx: DatabaseTransaction, scope: FinanceScope, id: string, expectedStatus: PixMandateStatus, patch: PixMandatePatch,
    guard?: { attemptedAt: string | null }): Promise<PixMandateRecord | null> {
    const sets = PATCH_COLUMNS.filter(([key]) => patch[key] !== undefined).map(([key, column, type]) => {
      const value = patch[key] as string | boolean | null;
      return type === 'timestamptz' ? sql`${sql.raw(column)} = ${value}::timestamptz` : sql`${sql.raw(column)} = ${value}`;
    });
    const guardSql = guard === undefined ? sql`` : guard.attemptedAt === null
      ? sql` AND m.attempted_at IS NULL`
      : sql` AND m.attempted_at = ${guard.attemptedAt}::timestamptz`;
    const rows = (await tx.execute(sql`
      UPDATE public.fin_pix_mandates AS m SET ${sql.join(sets, sql`, `)}
       WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.id = ${id}::uuid AND m.status = ${expectedStatus}${guardSql}
       RETURNING ${MANDATE_COLUMNS}
    `)).rows as MandateDbRow[];
    return rows[0] ? toMandate(rows[0]) : null;
  }

  async listActive(tx: DatabaseTransaction, scope: FinanceScope): Promise<PixMandateRecord[]> {
    const rows = (await tx.execute(sql`
      SELECT ${MANDATE_COLUMNS} FROM public.fin_pix_mandates AS m
       WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.status = 'ativa'
       ORDER BY m.created_at, m.id LIMIT 5000
    `)).rows as MandateDbRow[];
    return rows.map(toMandate);
  }

  async contractInstallments(tx: DatabaseTransaction, scope: FinanceScope, contractId: string, from: string, to: string): Promise<MandateInstallment[]> {
    // Parcelas do contrato: título de origem venda/contrato cuja venda (origin_ref) é do contrato.
    const rows = (await tx.execute(sql`
      SELECT i.id, i.due_date::text AS due_date, i.amount_cents::text AS amount_cents, i.paid_cents::text AS paid_cents, i.status, i.created_at
        FROM public.fin_installments AS i
        JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
        JOIN public.sales_documents AS s ON s.tenant_id = d.tenant_id AND s.company_id = d.company_id AND s.id::text = d.origin_ref
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId}
         AND s.contract_id = ${contractId}::uuid
         AND d.origin = ANY (ARRAY['venda', 'contrato']) AND d.direction = 'receber' AND d.status = 'ativo'
         AND i.status = ANY (ARRAY['aberta', 'parcial']) AND i.amount_cents > i.paid_cents
         AND i.due_date BETWEEN ${from}::date AND ${to}::date
       ORDER BY i.due_date, i.id
       LIMIT 500
    `)).rows as Array<{ id: string; due_date: string; amount_cents: string; paid_cents: string; status: InstallmentStatus; created_at: Date | string }>;
    return rows.map((row) => ({ installmentId: row.id, dueDate: row.due_date, amountCents: Number(row.amount_cents), paidCents: Number(row.paid_cents), status: row.status,
      createdAt: new Date(row.created_at).toISOString() }));
  }

  async insertNotice(tx: DatabaseTransaction, scope: FinanceScope, notice: NewPixMandateNotice): Promise<boolean> {
    const rows = (await tx.execute(sql`
      INSERT INTO public.fin_pix_mandate_notices (id, tenant_id, company_id, mandate_id, installment_id, code, message, due_date, amount_cents, created_by)
      VALUES (${notice.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${notice.mandateId}::uuid, ${notice.installmentId}::uuid, ${notice.code},
              ${notice.message}, ${notice.dueDate}::date, ${notice.amountCents}, ${notice.createdBy})
      ON CONFLICT DO NOTHING
      RETURNING id
    `)).rows as Array<{ id: string }>;
    return rows.length > 0;
  }

  async listNotices(tx: DatabaseTransaction, scope: FinanceScope, mandateId: string): Promise<PixMandateNotice[]> {
    if (!isMandateUuid(mandateId)) return [];
    const rows = (await tx.execute(sql`
      SELECT n.id, n.mandate_id, n.installment_id, n.code, n.message, n.due_date::text AS due_date, n.amount_cents::text AS amount_cents,
             n.created_by, n.created_at
        FROM public.fin_pix_mandate_notices AS n
       WHERE n.tenant_id = ${scope.tenantId} AND n.company_id = ${scope.companyId} AND n.mandate_id = ${mandateId.toLowerCase()}::uuid
       ORDER BY n.created_at DESC, n.id LIMIT 200
    `)).rows as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id), mandateId: String(row.mandate_id), installmentId: String(row.installment_id), code: row.code as PixMandateNoticeCode,
      message: String(row.message), dueDate: String(row.due_date), amountCents: Number(row.amount_cents), createdBy: String(row.created_by),
      createdAt: iso(row.created_at as Date | string),
    }));
  }
}

/* ------------------------------------------------------------------------------------------------
 * Em memória (testes de unidade e app de teste). Mesmas regras do banco que o serviço depende:
 * um vivo por contrato, idempotência por autor e chave, id do provedor único, guarda de transições.
 * ---------------------------------------------------------------------------------------------- */

const TRANSITIONS: Readonly<Record<PixMandateStatus, readonly PixMandateStatus[]>> = {
  criando: ['aguardando_autorizacao', 'falhou'],
  aguardando_autorizacao: ['ativa', 'recusada', 'cancelada', 'expirada'],
  ativa: ['cancelada', 'expirada'],
  recusada: [], cancelada: [], expirada: [], falhou: [],
};

type Scoped<T> = T & { scope: FinanceScope };

export class InMemoryPixMandatesRepository implements PixMandatesRepository<unknown>, PixMandateOwnerResolver {
  private readonly mandates = new Map<string, Scoped<PixMandateRecord>>();
  private readonly contracts = new Map<string, Scoped<MandateContractContext>>();
  private readonly installments = new Map<string, Array<MandateInstallment>>();
  private readonly notices = new Map<string, Scoped<PixMandateNotice>>();
  private readonly clock: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.clock = options.now ?? (() => new Date());
  }

  private key(scope: FinanceScope, id: string): string {
    return `${scope.tenantId}|${scope.companyId}|${id.toLowerCase()}`;
  }

  private same(scope: FinanceScope, other: FinanceScope): boolean {
    return scope.tenantId === other.tenantId && scope.companyId === other.companyId;
  }

  seedContract(scope: FinanceScope, contract: MandateContractContext): void {
    this.contracts.set(this.key(scope, contract.contractId), { ...structuredClone(contract), scope: { ...scope } });
  }

  seedContractInstallment(scope: FinanceScope, contractId: string, installment: MandateInstallment): void {
    const key = this.key(scope, contractId);
    const items = this.installments.get(key) ?? [];
    items.push(structuredClone(installment));
    this.installments.set(key, items);
  }

  patchContractInstallment(scope: FinanceScope, contractId: string, installmentId: string, patch: Partial<MandateInstallment>): void {
    const found = (this.installments.get(this.key(scope, contractId)) ?? []).find((item) => item.installmentId === installmentId);
    if (found) Object.assign(found, patch);
  }

  /** Transação em memória: o que a obra gravou volta atrás se ela lançar. */
  async atomically<T>(work: () => Promise<T>): Promise<T> {
    const mandates = new Map([...this.mandates].map(([key, value]) => [key, structuredClone(value)]));
    const notices = new Map([...this.notices].map(([key, value]) => [key, structuredClone(value)]));
    try {
      return await work();
    } catch (error) {
      this.mandates.clear();
      for (const [key, value] of mandates) this.mandates.set(key, value);
      this.notices.clear();
      for (const [key, value] of notices) this.notices.set(key, value);
      throw error;
    }
  }

  all(): PixMandateRecord[] {
    return [...this.mandates.values()].map(({ scope: _scope, ...rest }) => structuredClone(rest));
  }

  allNotices(): PixMandateNotice[] {
    return [...this.notices.values()].map(({ scope: _scope, ...rest }) => structuredClone(rest));
  }

  async resolveMandateOwner(provider: string, providerMandateId: string): Promise<FinanceScope | null> {
    for (const mandate of this.mandates.values()) {
      if (mandate.provider === provider && mandate.providerMandateId === providerMandateId) return { ...mandate.scope };
    }
    return null;
  }

  async contractContext(_tx: unknown, scope: FinanceScope, contractId: string): Promise<MandateContractContext | null> {
    if (!isMandateUuid(contractId)) return null;
    const found = this.contracts.get(this.key(scope, contractId));
    if (!found) return null;
    const { scope: _scope, ...context } = structuredClone(found);
    return context;
  }

  async insert(_tx: unknown, scope: FinanceScope, row: NewPixMandate): Promise<MandateInsertOutcome> {
    const mine = [...this.mandates.values()].filter((item) => this.same(item.scope, scope));
    if (this.mandates.has(this.key(scope, row.id)) || mine.some((item) => item.createdBy === row.createdBy && item.idempotencyKey === row.idempotencyKey)) return 'duplicate';
    if (mine.some((item) => item.contractId === row.contractId && (PIX_MANDATE_LIVE_STATUSES as readonly string[]).includes(item.status))) return 'live_conflict';
    if (!this.contracts.has(this.key(scope, row.contractId))) throw Object.assign(new Error('FK fin_pix_mandates_contract_fkey'), { code: '23503' });
    const now = this.clock().toISOString();
    this.mandates.set(this.key(scope, row.id), {
      ...structuredClone(row), scope: { ...scope }, status: 'criando', providerMandateId: null, authorizationPayload: null, authorizedAt: null,
      cancelledAt: null, cancelReason: null, cancelledBy: null, failureCode: null, failureMessage: null, outcomeUncertain: false, attemptedAt: null,
      createdAt: now, updatedAt: now, updatedBy: null,
    });
    return 'inserted';
  }

  private get(scope: FinanceScope, id: string): PixMandateRecord | null {
    const found = this.mandates.get(this.key(scope, id));
    if (!found) return null;
    const { scope: _scope, ...rest } = structuredClone(found);
    return rest;
  }

  async findById(_tx: unknown, scope: FinanceScope, id: string): Promise<PixMandateRecord | null> {
    return isMandateUuid(id) ? this.get(scope, id) : null;
  }

  async findByIdempotency(_tx: unknown, scope: FinanceScope, createdBy: string, key: string): Promise<PixMandateRecord | null> {
    const found = [...this.mandates.values()].find((item) => this.same(item.scope, scope) && item.createdBy === createdBy && item.idempotencyKey === key);
    return found ? this.get(scope, found.id) : null;
  }

  async findByProviderId(_tx: unknown, scope: FinanceScope, provider: string, providerMandateId: string): Promise<PixMandateRecord | null> {
    const found = [...this.mandates.values()].find((item) => this.same(item.scope, scope) && item.provider === provider && item.providerMandateId === providerMandateId);
    return found ? this.get(scope, found.id) : null;
  }

  async latestForContract(_tx: unknown, scope: FinanceScope, contractId: string): Promise<PixMandateRecord | null> {
    const mine = [...this.mandates.values()].filter((item) => this.same(item.scope, scope) && item.contractId === contractId.toLowerCase());
    const live = mine.find((item) => (PIX_MANDATE_LIVE_STATUSES as readonly string[]).includes(item.status));
    const latest = live ?? [...mine].sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    return latest ? this.get(scope, latest.id) : null;
  }

  async update(_tx: unknown, scope: FinanceScope, id: string, expectedStatus: PixMandateStatus, patch: PixMandatePatch,
    guard?: { attemptedAt: string | null }): Promise<PixMandateRecord | null> {
    const found = this.mandates.get(this.key(scope, id));
    if (!found || found.status !== expectedStatus) return null;
    if (guard && found.attemptedAt !== guard.attemptedAt) return null;
    if (patch.status !== undefined && patch.status !== found.status && !TRANSITIONS[found.status].includes(patch.status)) {
      throw Object.assign(new Error('PIX_MANDATE_STATUS_TRANSITION'), { code: '23514' });
    }
    if (found.providerMandateId !== null && patch.providerMandateId !== undefined && patch.providerMandateId !== found.providerMandateId) {
      throw Object.assign(new Error('PIX_MANDATE_IMMUTABLE'), { code: '42501' });
    }
    if (patch.providerMandateId) {
      const clash = [...this.mandates.values()].some((item) => item.id !== found.id && item.provider === found.provider && item.providerMandateId === patch.providerMandateId);
      if (clash) throw Object.assign(new Error('fin_pix_mandates_provider_mandate_key'), { code: '23505' });
    }
    Object.assign(found, Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)), { updatedAt: this.clock().toISOString() });
    return this.get(scope, id);
  }

  async listActive(_tx: unknown, scope: FinanceScope): Promise<PixMandateRecord[]> {
    return [...this.mandates.values()].filter((item) => this.same(item.scope, scope) && item.status === 'ativa')
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt)).map((item) => this.get(scope, item.id)!);
  }

  async contractInstallments(_tx: unknown, scope: FinanceScope, contractId: string, from: string, to: string): Promise<MandateInstallment[]> {
    return (this.installments.get(this.key(scope, contractId)) ?? [])
      .filter((item) => (item.status === 'aberta' || item.status === 'parcial') && item.amountCents > item.paidCents && item.dueDate >= from && item.dueDate <= to)
      .sort((left, right) => left.dueDate.localeCompare(right.dueDate) || left.installmentId.localeCompare(right.installmentId))
      .map((item) => structuredClone(item));
  }

  async insertNotice(_tx: unknown, scope: FinanceScope, notice: NewPixMandateNotice): Promise<boolean> {
    const exists = [...this.notices.values()].some((item) => this.same(item.scope, scope) && item.installmentId === notice.installmentId && item.code === notice.code);
    if (exists || this.notices.has(this.key(scope, notice.id))) return false;
    this.notices.set(this.key(scope, notice.id), { ...structuredClone(notice), scope: { ...scope }, createdAt: this.clock().toISOString() });
    return true;
  }

  async listNotices(_tx: unknown, scope: FinanceScope, mandateId: string): Promise<PixMandateNotice[]> {
    return [...this.notices.values()].filter((item) => this.same(item.scope, scope) && item.mandateId === mandateId)
      .map(({ scope: _scope, ...rest }) => structuredClone(rest));
  }
}
