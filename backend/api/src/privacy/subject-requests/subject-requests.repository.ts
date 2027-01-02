import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { toCents } from '../../../../shared/src/money.js';
import { companyTimeZoneSql, readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { legalHoldView } from './legal-holds.js';
import { KEPT_LOST_REASONS_LIST, anonymizedLostReason, anonymizedSalesDocumentText, erasedContractTerms, redactPartyTraces } from './party-anonymizer.js';
import { EMPTY_FINANCE_COUNTS, EMPTY_FINANCE_SNAPSHOT, EMPTY_FISCAL_COUNTS, EMPTY_FISCAL_SNAPSHOT, EMPTY_POS_COUNTS, privacyErrors } from './subject-requests.types.js';

import type { SQL } from 'drizzle-orm';
import type { PartyTraces } from './party-anonymizer.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { Party, PartyDocument, PartyDocumentKind, PartyKind, PartyRole, PartiesRepository } from '../../parties/index.js';
import type {
  AnonymizationApply,
  AnonymizationOutcome,
  ContractSnapshot,
  EraseSuspension,
  ExportFinance,
  ExportFiscal,
  ExportReceivable,
  ExportServiceOrder,
  FinanceAnonymizationCounts,
  FinanceSnapshot,
  FiscalAnonymizationCounts,
  FiscalSnapshot,
  HoldSummary,
  LegalHold,
  LegalHoldReason,
  NewSubjectRequest,
  PosAnonymizationCounts,
  PartyPersonalDataSource,
  PrivacyParty,
  PrivacySubjectsStore,
  ReceivableSnapshot,
  RetentionRecord,
  SaleSnapshot,
  SubjectRequest,
  SubjectRequestChannel,
  SubjectRequestClose,
  SubjectRequestListQuery,
  SubjectRequestStatus,
  SubjectRequestType,
  SubjectScope,
} from './subject-requests.types.js';

/**
 * F2-H3: unidade de trabalho da LGPD do titular — Postgres (RLS por empresa, SQL explícito sobre as
 * tabelas das outras tarefas, sem importar os repositórios delas) e memória (app de teste) com o
 * mesmo contrato.
 *
 * Onde a anonimização mexe (cada tabela F2 com dado pessoal, conferida nas migrações 20261202*):
 *   - parties / party_addresses / party_contacts (B1): cadastro limpo, nome trocado, endereços e
 *     contatos apagados (a busca acompanha pelo gatilho do search_text);
 *   - credit_checks (B5): resumo do provedor apagado (função dz23_private.privacy_purge_party_traces);
 *   - data_import_rows (E1): linha bruta, normalizada e erros esvaziados (mesma função);
 *   - crm_opportunities (C7): contato e observações apagados; título de toda oportunidade da pessoa vira
 *     genérico (F2-FIX10: sem depender de casar o nome); motivo de perda livre vira "Motivo removido
 *     (LGPD)" e o padrão da tela fica (F2-FIX11). O histórico de etapas (crm_stage_history.reason, só-
 *     inserção) recebe a mesma troca pela função dz23_private.privacy_redact_stage_history (F2-FIX12: a
 *     exceção ao gatilho só-inserção vale só dentro dela);
 *   - workspace_records (cópia antiga da E3: contacts, deals, pos-quotes, contracts) e o retrato da
 *     atividade dela (F2-FIX10): função dz23_private.privacy_purge_party_legacy_records;
 *   - sales_documents (C2): nada apagado (guarda legal), só o search_text recalculado para o nome
 *     antigo sumir da busca; nome e documento ficam em privacy_retention_records;
 *   - sales_contracts (D1/E3, F2-FIX11): com cobrança gerada, guarda (fonte sales_contract) e o nome e o
 *     documento trocados pelo genérico nos termos e nas observações; sem cobrança, termos só com o que
 *     não identifica a pessoa e observações apagadas. A busca acompanha pelo gatilho;
 *   - F3-H1, financeiro novo (razão da F3): títulos, baixas, razão, cobranças, extrato e Pix Automático
 *     ficam (guarda legal, retention_until) com o rótulo no lugar do nome; pagador da cobrança, regras
 *     aprendidas, planilha do financeiro e régua limpos — pela função dz23_private.f3_anonymize_party_finance
 *     (SECURITY DEFINER; a exceção às guardas só-inserção/imutáveis vale só dentro dela). O financeiro
 *     ANTIGO (workspace_records, recurso finance) não é mais lido: a C3 copiou tudo para o razão com o
 *     mesmo id de parcela e a C5 corta o recurso.
 *   - FIX-O11D (REQ-F5-121), PDV: a venda do PDV da pessoa (pos_sales.client_id) e a venda feita sem internet e sincronizada
 *     (pos_offline_sales, pelo clientId do corpo guardado) ficam (guarda legal); só a observação livre tem nome, documento,
 *     e-mail, telefone e endereço trocados (`redactPartyTraces`) — pelas funções SECURITY DEFINER da 20261213001800 (o PDV tem
 *     RLS por unidade e o corpo da venda offline é imutável fora da exceção da LGPD). A exportação traz as ordens de serviço.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

type RequestRow = {
  id: string;
  protocol: string;
  party_id: string | null;
  requester_name: string;
  channel: SubjectRequestChannel;
  type: SubjectRequestType;
  status: SubjectRequestStatus;
  details: string | null;
  opened_at: Date | string;
  due_at: Date | string;
  response: string | null;
  legal_basis: string | null;
  completed_at: Date | string | null;
  completed_by: string | null;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
  erase_pending: boolean;
  pending_doubts: number | string;
  legal_hold: { since: string; holds: HoldSummary[] } | null;
};

type HoldRow = { id: string; party_id: string | null; reason: LegalHoldReason; reference: string | null; created_at: Date | string; created_by: string; released_at: Date | string | null; released_by: string | null };
const HOLD_COLUMNS = sql.raw('h.id::text AS id, h.party_id::text AS party_id, h.reason, h.reference, h.created_at, h.created_by, h.released_at, h.released_by');

function toHold(row: HoldRow): LegalHold {
  return {
    id: row.id, partyId: row.party_id, reason: row.reason, reference: row.reference, createdAt: iso(row.created_at), createdBy: row.created_by, releasedAt: isoOrNull(row.released_at), releasedBy: row.released_by,
  };
}

const ERASE_PENDING = `EXISTS (SELECT 1 FROM public.privacy_erase_jobs AS job WHERE job.tenant_id = privacy_subject_requests.tenant_id AND job.company_id = privacy_subject_requests.company_id
    AND job.request_id = privacy_subject_requests.id AND job.status = 'incompleto' AND job.last_error_code IS DISTINCT FROM 'DOUBTS_PENDING')`;
const PENDING_DOUBTS = `(SELECT pg_catalog.count(*) FROM public.privacy_erase_doubts AS doubt WHERE doubt.tenant_id = privacy_subject_requests.tenant_id AND doubt.company_id = privacy_subject_requests.company_id
    AND doubt.request_id = privacy_subject_requests.id AND doubt.decision IS NULL)`;
const REQUEST_COLUMNS = sql.raw(`id::text AS id, protocol, party_id::text AS party_id, requester_name, channel, type, status, details,
  opened_at, due_at, response, legal_basis, completed_at, completed_by, created_by, created_at, updated_at,
  ${ERASE_PENDING} AS erase_pending,
  ${PENDING_DOUBTS} AS pending_doubts,
  (SELECT pg_catalog.jsonb_build_object('since', s.suspended_at, 'holds', waiting.holds) FROM public.privacy_erase_suspensions AS s CROSS JOIN LATERAL (
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id', h.id, 'reason', h.reason, 'reference', h.reference, 'createdAt', h.created_at) ORDER BY h.created_at, h.id) AS holds
        FROM public.privacy_legal_holds AS h WHERE h.tenant_id = s.tenant_id AND h.company_id = s.company_id AND h.released_at IS NULL
         AND (h.party_id = s.party_id OR h.id = ANY (s.hold_ids)) AND h.id <> ALL (s.decided_holds)) AS waiting
    WHERE s.tenant_id = privacy_subject_requests.tenant_id AND s.company_id = privacy_subject_requests.company_id AND s.request_id = privacy_subject_requests.id
      AND s.resumed_at IS NULL AND waiting.holds IS NOT NULL AND privacy_subject_requests.status IN ('aberto', 'em_andamento')) AS legal_hold`);

function iso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  return value === null || value === undefined ? null : iso(value);
}

function toRequest(row: RequestRow): SubjectRequest {
  return {
    id: row.id,
    protocol: row.protocol,
    partyId: row.party_id,
    requesterName: row.requester_name,
    channel: row.channel,
    type: row.type,
    status: row.status,
    details: row.details,
    openedAt: iso(row.opened_at),
    dueAt: iso(row.due_at),
    response: row.response,
    legalBasis: row.legal_basis,
    completedAt: isoOrNull(row.completed_at),
    completedBy: row.completed_by,
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    ...(row.erase_pending ? { erasePending: true as const } : {}),
    ...(Number(row.pending_doubts) > 0 ? { pendingDoubts: Number(row.pending_doubts) } : {}),
    ...(row.legal_hold ? { legalHold: legalHoldView(row.protocol, iso(row.legal_hold.since), row.legal_hold.holds.map((hold) => ({ ...hold, createdAt: iso(hold.createdAt) }))) } : {}),
  };
}

function documentOf(kind: string | null, value: string | null): PartyDocument | null {
  return kind && value ? { kind: kind as PartyDocumentKind, value } : null;
}

/** Lista de ids como um parâmetro só. */
const uuidList = (ids: readonly string[]): SQL => sql`${`{${ids.join(',')}}`}::uuid[]`;

/** Empresa explícita em toda consulta (além do RLS da transação). */
const by = (scope: SubjectScope): SQL => sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`;

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

/** R-SEG-19: processos abertos da pessoa: os dela, os dos documentos dela e os de `records`. */
export async function openLegalHoldsOf(tx: DatabaseTransaction, scope: SubjectScope, partyId: string, records: ReadonlyArray<{ source: string; sourceId: string }> = []): Promise<LegalHold[]> {
  if (!UUID.test(partyId)) return [];
  const own = sql`d.tenant_id = h.tenant_id AND d.company_id = h.company_id AND d.party_id = ${partyId}::uuid`;
  // Depois da anonimização o vínculo com o extrato e com os documentos está nos registros de guarda.
  const result = await tx.execute(sql`
    SELECT ${HOLD_COLUMNS} FROM public.privacy_legal_holds AS h
     WHERE h.tenant_id = ${scope.tenantId} AND h.company_id = ${scope.companyId} AND h.released_at IS NULL AND (h.party_id = ${partyId}::uuid
       OR EXISTS (SELECT 1 FROM public.privacy_legal_hold_links AS l WHERE l.tenant_id = h.tenant_id AND l.company_id = h.company_id AND l.hold_id = h.id AND l.kind = 'party' AND l.value = ${partyId}::uuid::text)
       OR (h.source = 'sales_document' AND EXISTS (SELECT 1 FROM public.sales_documents AS d WHERE ${own} AND d.id::text = h.source_id))
       OR (h.source = 'sales_contract' AND EXISTS (SELECT 1 FROM public.sales_contracts AS d WHERE ${own} AND d.id::text = h.source_id))
       OR (h.source = 'fin_document' AND EXISTS (SELECT 1 FROM public.fin_documents AS d WHERE ${own} AND d.id::text = h.source_id))
       OR (h.source = 'receivable' AND EXISTS (SELECT 1 FROM public.fin_documents AS d JOIN public.fin_installments AS i
             ON i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id WHERE ${own} AND i.id::text = h.source_id))
       OR (h.source = 'fin_pix_mandate' AND EXISTS (SELECT 1 FROM public.fin_pix_mandates AS d WHERE ${own} AND d.id::text = h.source_id))
       OR (h.source = 'fin_dda_boleto' AND EXISTS (SELECT 1 FROM public.fin_dda_boletos AS d WHERE ${own} AND d.id::text = h.source_id))
       OR EXISTS (SELECT 1 FROM public.privacy_retention_records AS d WHERE ${own} AND d.source = h.source AND d.source_id = h.source_id)
       OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_to_recordset(${JSON.stringify(records.map(({ source, sourceId }) => ({ source, sourceId })))}::jsonb) AS r(source text, "sourceId" text)
                   WHERE r.source = h.source AND r."sourceId" = h.source_id))
     ORDER BY h.created_at, h.id`);
  return (result.rows as HoldRow[]).map(toHold);
}

export class DrizzlePrivacySubjectsStore implements PrivacySubjectsStore<DatabaseTransaction> {
  constructor(private readonly database: DatabaseService) {}

  transaction<T>(scope: SubjectScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.database.withTenantScope(scope, work);
  }

  auditTransaction(tx: DatabaseTransaction): DatabaseTransaction {
    return tx;
  }

  businessTimeZone(tx: DatabaseTransaction, scope: SubjectScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  private read<T>(tx: DatabaseTransaction | undefined, scope: SubjectScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return tx ? work(tx) : this.database.withTenantScope(scope, work);
  }

  async nextProtocolNumber(tx: DatabaseTransaction, scope: SubjectScope, year: number): Promise<number> {
    // Fila por empresa e ano até o fim da transação: dois pedidos simultâneos nunca levam o mesmo
    // número (e o UNIQUE do protocolo garante o mesmo se alguém furar a fila).
    await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`privacy_subject_requests:${scope.tenantId}:${scope.companyId}:${year}`}, 0))`);
    const result = await tx.execute(sql`
      SELECT COALESCE(pg_catalog.max(pg_catalog.substr(protocol, 11)::integer), 0) + 1 AS next
        FROM public.privacy_subject_requests
       WHERE ${by(scope)} AND protocol LIKE ${`LGPD-${year}-%`}
    `);
    return Number((result.rows[0] as { next: number | string }).next);
  }

  async findByIdempotencyKey(tx: DatabaseTransaction | undefined, scope: SubjectScope, idempotencyKey: string): Promise<SubjectRequest | null> {
    return this.read(tx, scope, async (inner) => {
      const result = await inner.execute(sql`SELECT ${REQUEST_COLUMNS} FROM public.privacy_subject_requests WHERE ${by(scope)} AND idempotency_key = ${idempotencyKey}`);
      const row = result.rows[0] as RequestRow | undefined;
      return row ? toRequest(row) : null;
    });
  }

  async insertRequest(tx: DatabaseTransaction, scope: SubjectScope, request: NewSubjectRequest): Promise<SubjectRequest> {
    const result = await tx.execute(sql`
      INSERT INTO public.privacy_subject_requests (
        id, tenant_id, company_id, protocol, party_id, requester_name, channel, type, details,
        opened_at, due_at, idempotency_key, created_by, updated_by
      ) VALUES (
        ${request.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${request.protocol}, ${request.partyId}::uuid,
        ${request.requesterName}, ${request.channel}, ${request.type}, ${request.details},
        ${request.openedAt.toISOString()}::timestamptz, ${request.dueAt.toISOString()}::timestamptz, ${request.idempotencyKey},
        ${request.actorId}, ${request.actorId}
      )
      RETURNING ${REQUEST_COLUMNS}
    `);
    return toRequest(result.rows[0] as RequestRow);
  }

  async getRequest(tx: DatabaseTransaction | undefined, scope: SubjectScope, id: string, lock = false): Promise<SubjectRequest | null> {
    if (!UUID.test(id)) return null;
    return this.read(tx, scope, async (inner) => {
      const result = await inner.execute(sql`
        SELECT ${REQUEST_COLUMNS} FROM public.privacy_subject_requests
         WHERE ${by(scope)} AND id = ${id}::uuid AND deleted_at IS NULL
        ${lock ? sql`FOR UPDATE` : sql``}
      `);
      const row = result.rows[0] as RequestRow | undefined;
      return row ? toRequest(row) : null;
    });
  }

  async closeRequest(tx: DatabaseTransaction, scope: SubjectScope, id: string, close: SubjectRequestClose): Promise<SubjectRequest> {
    const result = await tx.execute(sql`
      UPDATE public.privacy_subject_requests
         SET status = ${close.status}, response = ${close.response},
             legal_basis = COALESCE(${close.legalBasis ?? null}::text, legal_basis),
             party_id = COALESCE(party_id, ${close.partyId ?? null}::uuid),
             completed_at = ${close.at.toISOString()}::timestamptz, completed_by = ${close.actorId}, updated_by = ${close.actorId}
       WHERE ${by(scope)} AND id = ${id}::uuid AND status IN ('aberto', 'em_andamento')
      RETURNING ${REQUEST_COLUMNS}
    `);
    const row = result.rows[0] as RequestRow | undefined;
    if (!row) throw privacyErrors.requestClosed();
    return toRequest(row);
  }

  async startRequest(tx: DatabaseTransaction, scope: SubjectScope, id: string, input: { partyId: string; actorId: string }): Promise<SubjectRequest> {
    const result = await tx.execute(sql`
      UPDATE public.privacy_subject_requests SET status = 'em_andamento', party_id = COALESCE(party_id, ${input.partyId}::uuid), updated_by = ${input.actorId}
       WHERE ${by(scope)} AND id = ${id}::uuid AND status IN ('aberto', 'em_andamento')
      RETURNING ${REQUEST_COLUMNS}
    `);
    const row = result.rows[0] as RequestRow | undefined;
    if (!row) throw privacyErrors.requestClosed();
    return toRequest(row);
  }

  async openLegalHolds(tx: DatabaseTransaction, scope: SubjectScope, partyId: string, records: ReadonlyArray<{ source: string; sourceId: string }> = []): Promise<LegalHold[]> {
    return openLegalHoldsOf(tx, scope, partyId, records);
  }

  async listLegalHolds(scope: SubjectScope, partyId: string): Promise<LegalHold[]> {
    if (!UUID.test(partyId)) return [];
    return this.database.withTenantScope(scope, async (tx) => ((await tx.execute(sql`
      SELECT ${HOLD_COLUMNS} FROM public.privacy_legal_holds AS h WHERE h.tenant_id = ${scope.tenantId} AND h.company_id = ${scope.companyId} AND h.party_id = ${partyId}::uuid
       ORDER BY h.released_at IS NOT NULL, h.created_at DESC, h.id`)).rows as HoldRow[]).map(toHold));
  }

  async insertLegalHold(tx: DatabaseTransaction, scope: SubjectScope, input: { partyId: string; reason: LegalHoldReason; reference: string | null; previousPhones?: readonly string[]; actorId: string }): Promise<LegalHold> {
    const result = await tx.execute(sql`
      INSERT INTO public.privacy_legal_holds AS h (tenant_id, company_id, party_id, reason, reference, created_at, created_by, updated_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${input.partyId}::uuid, ${input.reason}, ${input.reference}, pg_catalog.clock_timestamp(), ${input.actorId}, ${input.actorId})
      RETURNING ${HOLD_COLUMNS}`);
    const hold = toHold(result.rows[0] as HoldRow);
    if (input.previousPhones?.length) await tx.execute(sql`SELECT dz23_private.privacy_legal_hold_add_phones(${hold.id}::uuid, ARRAY(SELECT pg_catalog.jsonb_array_elements_text(${JSON.stringify(input.previousPhones)}::jsonb)))`);
    return hold;
  }

  async getLegalHold(tx: DatabaseTransaction | undefined, scope: SubjectScope, id: string, lock = false): Promise<LegalHold | null> {
    if (!UUID.test(id)) return null;
    return this.read(tx, scope, async (inner) => {
      const row = (await inner.execute(sql`
        SELECT ${HOLD_COLUMNS} FROM public.privacy_legal_holds AS h WHERE h.tenant_id = ${scope.tenantId} AND h.company_id = ${scope.companyId} AND h.id = ${id}::uuid
        ${lock ? sql`FOR UPDATE` : sql``}`)).rows[0] as HoldRow | undefined;
      return row ? toHold(row) : null;
    });
  }

  async releaseLegalHold(tx: DatabaseTransaction, scope: SubjectScope, id: string, actorId: string): Promise<LegalHold> {
    const row = (await tx.execute(sql`
      UPDATE public.privacy_legal_holds AS h SET released_at = pg_catalog.now(), released_by = ${actorId}, updated_by = ${actorId}
       WHERE h.tenant_id = ${scope.tenantId} AND h.company_id = ${scope.companyId} AND h.id = ${id}::uuid AND h.released_at IS NULL
      RETURNING ${HOLD_COLUMNS}`)).rows[0] as HoldRow | undefined;
    if (!row) throw privacyErrors.legalHoldReleased();
    return toHold(row);
  }

  async suspensionOf(tx: DatabaseTransaction, scope: SubjectScope, requestId: string): Promise<EraseSuspension | null> {
    const row = (await tx.execute(sql`
      SELECT party_id::text AS party_id, pg_catalog.to_jsonb(reasons) AS reasons, pg_catalog.to_jsonb(hold_ids) AS hold_ids, suspended_at, resumed_at, pg_catalog.to_jsonb(decided_holds) AS decided_holds
        FROM public.privacy_erase_suspensions
       WHERE ${by(scope)} AND request_id = ${requestId}::uuid`)).rows[0] as { party_id: string; reasons: LegalHoldReason[]; hold_ids: string[]; suspended_at: Date | string; resumed_at: Date | string | null; decided_holds: string[] } | undefined;
    return row ? { partyId: row.party_id, reasons: row.reasons, holdIds: row.hold_ids, suspendedAt: iso(row.suspended_at), resumedAt: isoOrNull(row.resumed_at), decidedHolds: row.decided_holds } : null;
  }

  async suspendErase(tx: DatabaseTransaction, scope: SubjectScope, input: { requestId: string; partyId: string; reasons: LegalHoldReason[]; holdIds: string[]; actorId: string }): Promise<void> {
    await tx.execute(sql`
      INSERT INTO public.privacy_erase_suspensions AS s (tenant_id, company_id, request_id, party_id, reasons, hold_ids, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${input.requestId}::uuid, ${input.partyId}::uuid, ${`{${input.reasons.join(',')}}`}::text[], ${uuidList(input.holdIds)}, ${input.actorId})
      ON CONFLICT (tenant_id, company_id, request_id) DO UPDATE
        SET reasons = EXCLUDED.reasons, hold_ids = EXCLUDED.hold_ids, suspended_at = CASE WHEN s.resumed_at IS NULL THEN s.suspended_at ELSE pg_catalog.now() END, resumed_at = NULL, updated_at = pg_catalog.now()`);
  }

  async resumeSuspended(tx: DatabaseTransaction, scope: SubjectScope, requestId: string): Promise<void> {
    await tx.execute(sql`UPDATE public.privacy_erase_suspensions SET resumed_at = pg_catalog.now(), updated_at = pg_catalog.now()
      WHERE ${by(scope)} AND request_id = ${requestId}::uuid AND resumed_at IS NULL`);
  }

  async decideSuspension(tx: DatabaseTransaction, scope: SubjectScope, input: { requestId: string; reason: string; holdIds: string[]; actorId: string }): Promise<void> {
    // O banco confere os processos citados e põe a hora da decisão (gatilho da tabela).
    await tx.execute(sql`UPDATE public.privacy_erase_suspensions
        SET decided_holds = decided_holds || ${uuidList(input.holdIds)}, decision_reason = ${input.reason}, decided_by = ${input.actorId}, decided_at = pg_catalog.clock_timestamp(), updated_at = pg_catalog.now()
      WHERE ${by(scope)} AND request_id = ${input.requestId}::uuid AND resumed_at IS NULL`);
  }

  async suspendedRequests(scope: SubjectScope, partyId?: string): Promise<Array<{ requestId: string; partyId: string }>> {
    return this.database.withTenantScope(scope, async (tx) => ((await tx.execute(sql`
      SELECT s.request_id::text AS request_id, s.party_id::text AS party_id FROM public.privacy_erase_suspensions AS s
        JOIN public.privacy_subject_requests AS r ON r.tenant_id = s.tenant_id AND r.company_id = s.company_id AND r.id = s.request_id
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.resumed_at IS NULL AND r.status IN ('aberto', 'em_andamento') AND r.deleted_at IS NULL
         ${partyId === undefined ? sql`` : sql`AND s.party_id = ${partyId}::uuid`}
       ORDER BY s.suspended_at, s.request_id`)).rows as Array<{ request_id: string; party_id: string }>).map((row) => ({ requestId: row.request_id, partyId: row.party_id })));
  }

  async listRequests(scope: SubjectScope, query: SubjectRequestListQuery, now: Date): Promise<{ items: SubjectRequest[]; total: number }> {
    const filters: SQL[] = [by(scope), sql`deleted_at IS NULL`];
    if (query.id) {
      if (!UUID.test(query.id)) return { items: [], total: 0 };
      filters.push(sql`id = ${query.id}::uuid`);
    }
    if (query.status) filters.push(sql`status = ${query.status}`);
    if (query.type) filters.push(sql`type = ${query.type}`);
    if (query.partyId) {
      if (!UUID.test(query.partyId)) return { items: [], total: 0 };
      filters.push(sql`party_id = ${query.partyId}::uuid`);
    }
    if (query.createdBy) filters.push(sql`created_by = ${query.createdBy}`);
    if (query.dueWithinDays !== undefined) {
      const limit = new Date(now.getTime() + query.dueWithinDays * 86_400_000);
      filters.push(sql`status IN ('aberto', 'em_andamento') AND due_at <= ${limit.toISOString()}::timestamptz`);
    }
    if (query.erasePending !== undefined) filters.push(sql`(${sql.raw(ERASE_PENDING)} OR ${sql.raw(PENDING_DOUBTS)} > 0) = ${query.erasePending}`);
    const where = sql.join(filters, sql` AND `);
    const offset = (query.page - 1) * query.pageSize;
    return this.database.withTenantScope(scope, async (tx) => {
      const items = await tx.execute(sql`
        SELECT ${REQUEST_COLUMNS} FROM public.privacy_subject_requests WHERE ${where}
         ORDER BY CASE WHEN status IN ('aberto', 'em_andamento') THEN 0 ELSE 1 END, due_at, protocol
         LIMIT ${query.pageSize} OFFSET ${offset}
      `);
      const total = await tx.execute(sql`SELECT pg_catalog.count(*)::integer AS total FROM public.privacy_subject_requests WHERE ${where}`);
      return { items: (items.rows as RequestRow[]).map(toRequest), total: Number((total.rows[0] as { total: number }).total) };
    });
  }

  async getParty(tx: DatabaseTransaction | undefined, scope: SubjectScope, partyId: string, lock = false): Promise<PrivacyParty | null> {
    if (!UUID.test(partyId)) return null;
    return this.read(tx, scope, async (inner) => {
      const result = await inner.execute(sql`
        SELECT id::text AS id, name, roles, owner_id, document_kind, document_value, anonymized_at
          FROM public.parties WHERE ${by(scope)} AND id = ${partyId}::uuid
        ${lock ? sql`FOR UPDATE` : sql``}
      `);
      const row = result.rows[0] as { id: string; name: string; roles: PartyRole[]; owner_id: string; document_kind: string | null; document_value: string | null; anonymized_at: Date | string | null } | undefined;
      if (!row) return null;
      return {
        id: row.id,
        name: row.name,
        roles: [...row.roles],
        ownerId: row.owner_id,
        document: documentOf(row.document_kind, row.document_value),
        anonymizedAt: isoOrNull(row.anonymized_at),
      };
    });
  }

  async loadPersonalData(scope: SubjectScope, partyId: string): Promise<PartyPersonalDataSource | null> {
    if (!UUID.test(partyId)) return null;
    return this.database.withTenantScope(scope, async (tx) => {
      const partyResult = await tx.execute(sql`
        SELECT id::text AS id, kind, roles, name, trade_name, document_kind, document_value, state_registration, state_registration_uf,
               municipal_registration, foreign_tax_id, foreign_tax_id_absence_reason, email, phone, mobile, birth_date::text AS birth_date, notes, tags, active,
               deleted_at IS NOT NULL AS deleted, anonymized_at, retention_until::text AS retention_until, created_at, updated_at
          FROM public.parties WHERE ${by(scope)} AND id = ${partyId}::uuid
      `);
      const party = partyResult.rows[0] as {
        id: string; kind: PartyKind; roles: PartyRole[]; name: string; trade_name: string | null; document_kind: string | null; document_value: string | null;
        state_registration: string | null; state_registration_uf: string | null; municipal_registration: string | null;
        foreign_tax_id: string | null; foreign_tax_id_absence_reason: string | null; email: string | null; phone: string | null;
        mobile: string | null; birth_date: string | null; notes: string | null; tags: string[]; active: boolean; deleted: boolean;
        anonymized_at: Date | string | null; retention_until: string | null; created_at: Date | string; updated_at: Date | string;
      } | undefined;
      if (!party) return null;
      const id = sql`${partyId}::uuid`;
      const addresses = await tx.execute(sql`
        SELECT kind, postal_code, street, number, complement, district, city, city_ibge, state, country
          FROM public.party_addresses WHERE ${by(scope)} AND party_id = ${id} AND deleted_at IS NULL ORDER BY "position", created_at
      `);
      const contacts = await tx.execute(sql`
        SELECT name, role, email, phone, is_billing FROM public.party_contacts
         WHERE ${by(scope)} AND party_id = ${id} AND deleted_at IS NULL ORDER BY "position", created_at
      `);
      const sales = await tx.execute(sql`
        SELECT id::text AS id, kind, number, status, issue_date::text AS issue_date, total::text AS total
          FROM public.sales_documents WHERE ${by(scope)} AND party_id = ${id} AND deleted_at IS NULL ORDER BY issue_date, kind, number
      `);
      // F3-H1: os títulos a receber vêm do razão (parcela com o mesmo id do título antigo, C3).
      const receivables = await tx.execute(sql`
        SELECT i.id::text AS id, d.description, i.amount_cents::text AS amount_cents, i.due_date::text AS due_date, i.status
          FROM public.fin_installments i
          JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
         WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND d.party_id = ${id} AND d.direction = 'receber'
         ORDER BY i.due_date, d.id, i.number
      `);
      const finance = await loadFinanceExport(tx, scope, partyId, party.document_value);
      // F4-H5: o fiscal da pessoa (notas em que é destinatária, recebidas dela e envios).
      const fiscal = await loadFiscalExport(tx, scope, partyId, party.document_value);
      // FIX-O11D: as ordens de serviço da pessoa (dados, aceite e a referência das fotos e do traço).
      const serviceOrders = await loadServiceOrdersExport(tx, scope, partyId);
      const contracts = await tx.execute(sql`
        SELECT id::text AS id, number, status, start_date::text AS start_date
          FROM public.sales_contracts WHERE ${by(scope)} AND party_id = ${id} AND deleted_at IS NULL ORDER BY number
      `);
      const opportunities = await tx.execute(sql`
        SELECT id::text AS id, title, status, contact_name, created_at
          FROM public.crm_opportunities WHERE ${by(scope)} AND party_id = ${id} AND deleted_at IS NULL ORDER BY created_at
      `);
      const credit = await tx.execute(sql`
        SELECT checked_at, provider, risk_band, score, recommendation, legal_basis
          FROM public.credit_checks WHERE ${by(scope)} AND party_id = ${id} AND deleted_at IS NULL ORDER BY checked_at DESC
      `);
      const importRows = await tx.execute(sql`
        SELECT pg_catalog.count(*)::integer AS total FROM public.data_import_rows WHERE ${by(scope)} AND record_id = ${id} AND deleted_at IS NULL
      `);
      const requests = await tx.execute(sql`
        SELECT protocol, type, status, opened_at FROM public.privacy_subject_requests
         WHERE ${by(scope)} AND party_id = ${id} AND deleted_at IS NULL ORDER BY opened_at
      `);
      const audit = await tx.execute(sql`
        SELECT pg_catalog.count(*)::integer AS total FROM public.audit_trail WHERE ${by(scope)} AND record_id = ${partyId}
      `);
      return {
        party: {
          id: party.id,
          kind: party.kind,
          roles: [...party.roles],
          name: party.name,
          tradeName: party.trade_name,
          document: documentOf(party.document_kind, party.document_value),
          stateRegistration: party.state_registration,
          stateRegistrationUf: party.state_registration_uf,
          municipalRegistration: party.municipal_registration,
          foreignTaxId: party.foreign_tax_id ?? null,
          foreignTaxIdAbsenceReason: party.foreign_tax_id_absence_reason ?? null,
          email: party.email,
          phone: party.phone,
          mobile: party.mobile,
          birthDate: party.birth_date,
          notes: party.notes,
          tags: [...party.tags],
          active: party.active,
          deleted: party.deleted,
          anonymizedAt: isoOrNull(party.anonymized_at),
          retentionUntil: party.retention_until,
          createdAt: iso(party.created_at),
          updatedAt: iso(party.updated_at),
        },
        addresses: (addresses.rows as Array<Record<string, string | null>>).map((row) => ({
          kind: row.kind ?? 'principal',
          postalCode: row.postal_code ?? null,
          street: row.street ?? null,
          number: row.number ?? null,
          complement: row.complement ?? null,
          district: row.district ?? null,
          city: row.city ?? null,
          cityIbge: row.city_ibge ?? null,
          state: row.state ?? null,
          country: row.country ?? 'BR',
        })),
        contacts: (contacts.rows as Array<{ name: string; role: string | null; email: string | null; phone: string | null; is_billing: boolean }>).map((row) => ({
          name: row.name, role: row.role, email: row.email, phone: row.phone, isBilling: row.is_billing,
        })),
        sales: (sales.rows as Array<{ id: string; kind: string; number: number | string; status: string; issue_date: string; total: string }>).map((row) => ({
          id: row.id, kind: row.kind, number: Number(row.number), status: row.status, issueDate: row.issue_date, totalCents: toCents(row.total),
        })),
        receivables: (receivables.rows as Array<{ id: string; description: string; amount_cents: string; due_date: string; status: string }>).map((row): ExportReceivable => ({
          id: row.id,
          description: row.description,
          amountCents: Number(row.amount_cents),
          dueDate: row.due_date,
          status: row.status,
        })),
        contracts: (contracts.rows as Array<{ id: string; number: number | string; status: string; start_date: string | null }>).map((row) => ({
          id: row.id, number: Number(row.number), status: row.status, startDate: row.start_date,
        })),
        opportunities: (opportunities.rows as Array<{ id: string; title: string; status: string; contact_name: string | null; created_at: Date | string }>).map((row) => ({
          id: row.id, title: row.title, status: row.status, contactName: row.contact_name, createdAt: iso(row.created_at),
        })),
        creditChecks: (credit.rows as Array<{ checked_at: Date | string; provider: string; risk_band: string; score: number | null; recommendation: string; legal_basis: string }>).map((row) => ({
          checkedAt: iso(row.checked_at), provider: row.provider, riskBand: row.risk_band, score: row.score, recommendation: row.recommendation, legalBasis: row.legal_basis,
        })),
        importRows: Number((importRows.rows[0] as { total: number }).total),
        privacyRequests: (requests.rows as Array<{ protocol: string; type: string; status: string; opened_at: Date | string }>).map((row) => ({
          protocol: row.protocol, type: row.type, status: row.status, openedAt: iso(row.opened_at),
        })),
        auditEvents: Number((audit.rows[0] as { total: number }).total),
        finance,
        fiscal,
        serviceOrders,
      };
    });
  }

  async salesOf(tx: DatabaseTransaction, scope: SubjectScope, partyId: string): Promise<SaleSnapshot[]> {
    const result = await tx.execute(sql`
      SELECT id::text AS id, kind, status, issue_date::text AS issue_date
        FROM public.sales_documents WHERE ${by(scope)} AND party_id = ${partyId}::uuid ORDER BY issue_date, kind, number
    `);
    return (result.rows as Array<{ id: string; kind: SaleSnapshot['kind']; status: string; issue_date: string }>).map((row) => ({
      id: row.id, kind: row.kind, status: row.status, issueDate: row.issue_date,
    }));
  }

  // F3-FIX7a: `receivablesOf` (stub vazio desde a F3-H1) saiu da porta: os títulos em JSON antigo (workspace_records)
  // saíram de cena (a C3 copiou para o razão com o mesmo id de parcela e a C5 corta o recurso). Quem bloqueia e guarda
  // os títulos é `financeOf`; a exportação lê os títulos a receber do razão (`loadPersonalData`).

  async financeOf(tx: DatabaseTransaction, scope: SubjectScope, partyId: string): Promise<FinanceSnapshot> {
    if (!UUID.test(partyId)) return { ...EMPTY_FINANCE_SNAPSHOT };
    const id = sql`${partyId}::uuid`;
    const documents = await tx.execute(sql`
      SELECT d.id::text AS id, d.direction, d.status,
             (SELECT pg_catalog.count(*)::int FROM public.fin_installments i
               WHERE i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id AND i.status IN ('aberta', 'parcial')) AS open_installments,
             -- F3-GUARDA: o fato do título (competência, vencimentos, baixas, cancelamento e renegociação) num lugar só, o
             -- mesmo que a anonimização no banco e o expurgo usam.
             dz23_private.privacy_document_fact_date(d.tenant_id, d.company_id, d.id)::text AS fact_date
        FROM public.fin_documents d
       WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.party_id = ${id}
       ORDER BY d.competence_date, d.id
    `);
    const pending = (await tx.execute(sql`
      SELECT
        (SELECT pg_catalog.count(*)::int FROM public.fin_charges c
           JOIN public.fin_installments i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.installment_id
           JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
          WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND d.party_id = ${id} AND c.status IN ('criando', 'ativa')) AS charges,
        (SELECT pg_catalog.count(*)::int FROM public.fin_pix_mandates m
          WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.party_id = ${id}
            AND m.status IN ('criando', 'aguardando_autorizacao', 'ativa')) AS mandates,
        (SELECT pg_catalog.count(*)::int FROM public.fin_unapplied_payments u
           JOIN public.fin_installments i ON i.tenant_id = u.tenant_id AND i.company_id = u.company_id AND i.id = u.installment_id
           JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
          WHERE u.tenant_id = ${scope.tenantId} AND u.company_id = ${scope.companyId} AND d.party_id = ${id} AND u.status = 'pendente') AS unapplied
    `)).rows[0] as { charges: number; mandates: number; unapplied: number };
    const party = (await tx.execute(sql`
      SELECT name, document_value FROM public.parties WHERE ${by(scope)} AND id = ${id}
    `)).rows[0] as { name: string; document_value: string | null } | undefined;
    // Extrato: ainda sem guarda de outro pedido (a linha é mascarada uma vez só).
    const notRetained = sql`NOT EXISTS (SELECT 1 FROM public.privacy_retention_records r
                          WHERE r.tenant_id = t.tenant_id AND r.company_id = t.company_id AND r.source = 'fin_bank_transaction' AND r.source_id = t.id::text)`;
    const transactions = (await tx.execute(sql`
      SELECT t.id::text AS id, t.posted_on::text AS posted_on, t.counterparty_name, t.counterparty_document,
             -- F3-GUARDA: fato de cada título conciliado com a linha (a linha conciliada segue a guarda do título).
             ARRAY(SELECT dz23_private.privacy_document_fact_date(t.tenant_id, t.company_id, x.document_id)::text
                     FROM pg_catalog.unnest(dz23_private.privacy_bank_transaction_documents(t.tenant_id, t.company_id, t.id)) AS x(document_id)
                    ORDER BY 1) AS linked_fact_dates
        FROM public.fin_bank_transactions t
       WHERE ${partyBankTransactions(scope, partyId, party?.name ?? null, party?.document_value ?? null, 'anonymize')}
         AND ${notRetained}
       ORDER BY t.posted_on, t.id
    `)).rows as Array<{ id: string; posted_on: string; counterparty_name: string | null; counterparty_document: string | null; linked_fact_dates: string[] | string | null }>;
    // F3-FIX7a: linhas só com o nome dela, sem documento, que ficam de fora por haver homônimo na empresa (registradas).
    const ambiguous = (await tx.execute(sql`
      SELECT pg_catalog.count(*)::int AS total
        FROM public.fin_bank_transactions t
       WHERE t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId}
         AND ${sameNameWithoutDocument(party?.name ?? null)} AND ${homonymOf(scope, partyId, party?.name ?? null)}
         AND NOT ${reconciledWithParty(partyId)}
         AND ${notRetained}
    `)).rows[0] as { total: number };
    const mandates = (await tx.execute(sql`
      SELECT m.id::text AS id, GREATEST(m.start_date, m.end_date, dz23_private.privacy_business_date(m.tenant_id, m.company_id, m.authorized_at),
             dz23_private.privacy_business_date(m.tenant_id, m.company_id, m.cancelled_at))::text AS fact_date
        FROM public.fin_pix_mandates m
       WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.party_id = ${id}
       ORDER BY m.created_at, m.id
    `)).rows as Array<{ id: string; fact_date: string }>;
    return {
      documents: (documents.rows as Array<{ id: string; direction: 'receber' | 'pagar'; status: string; open_installments: number; fact_date: string }>).map((row) => ({
        id: row.id, direction: row.direction, status: row.status, openInstallments: Number(row.open_installments), factDate: row.fact_date,
      })),
      activeCharges: Number(pending.charges),
      activePixMandates: Number(pending.mandates),
      pendingUnappliedPayments: Number(pending.unapplied),
      bankTransactions: transactions.map((row) => ({
        id: row.id, postedOn: row.posted_on, counterpartyName: row.counterparty_name, counterpartyDocument: row.counterparty_document,
        linkedFactDates: textArray(row.linked_fact_dates),
      })),
      pixMandates: mandates.map((row) => ({ id: row.id, factDate: row.fact_date })),
      ambiguousBankTransactions: Number(ambiguous.total),
    };
  }

  async contractsOf(tx: DatabaseTransaction, scope: SubjectScope, partyId: string): Promise<ContractSnapshot[]> {
    // Vivos e removidos: o removido com cobrança também prova obrigação; o sem cobrança também tem o nome.
    const result = await tx.execute(sql`
      SELECT c.id::text AS id, c.number, c.status, c.deleted_at IS NOT NULL AS deleted,
             GREATEST(c.billings_generated, count(b.id)::int) AS billings, max(b.due_date)::text AS last_billing_date
        FROM public.sales_contracts c
        LEFT JOIN public.sales_contract_billings b
          ON b.tenant_id = c.tenant_id AND b.company_id = c.company_id AND b.contract_id = c.id AND b.status = 'gerada'
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.party_id = ${partyId}::uuid
       GROUP BY c.id
       ORDER BY c.number
    `);
    return (result.rows as Array<{ id: string; number: number | string; status: string; deleted: boolean; billings: number | string; last_billing_date: string | null }>).map((row) => ({
      id: row.id,
      number: Number(row.number),
      status: row.status,
      deleted: row.deleted,
      billings: Number(row.billings),
      lastBillingDate: row.last_billing_date,
    }));
  }

  async fiscalOf(tx: DatabaseTransaction, scope: SubjectScope, partyId: string): Promise<FiscalSnapshot> {
    if (!UUID.test(partyId) || !UUID.test(scope.tenantId) || !UUID.test(scope.companyId)) return { ...EMPTY_FISCAL_SNAPSHOT, documents: [] };
    const rows = await tx.execute(sql`SELECT d.id::text AS id, d.canonical_status AS status,
        -- FUSO-3: o dia da nota é o do relógio do estabelecimento emitente (regra do documento fiscal); sem ele, o da empresa.
        COALESCE((d.authorized_at AT TIME ZONE COALESCE(e.time_zone, ${companyTimeZoneSql(scope)}))::date, d.fact_date)::text AS fact_date
        FROM public.fiscal_documents AS d
        LEFT JOIN public.company_establishments AS e ON e.tenant_id = d.tenant_key AND e.company_id = d.company_key AND e.id = d.establishment_id
       WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND d.model_version = 2 AND d.recipient_party_id = ${partyId}::uuid
       ORDER BY d.fact_date, d.id`);
    const documents = (rows.rows as Array<{ id: string; status: string; fact_date: string }>).map((row) => ({ id: row.id, status: row.status, factDate: row.fact_date }));
    return { documents, pendingDocuments: documents.filter((row) => FISCAL_IN_TRANSIT.has(row.status)).length };
  }

  async anonymize(tx: DatabaseTransaction, scope: SubjectScope, apply: AnonymizationApply): Promise<AnonymizationOutcome> {
    const id = sql`${apply.partyId}::uuid`;
    // F2-FIX13: e-mail, telefones e endereços da pessoa (e dos contatos) lidos ANTES de apagar — para
    // sair também do texto guardado (contratos com cobrança, observações de vendas e pedidos).
    const traces = await this.partyTraces(tx, scope, apply);
    const addresses = await tx.execute(sql`DELETE FROM public.party_addresses WHERE ${by(scope)} AND party_id = ${id}`);
    const contacts = await tx.execute(sql`DELETE FROM public.party_contacts WHERE ${by(scope)} AND party_id = ${id}`);
    const updated = await tx.execute(sql`
      UPDATE public.parties
         SET name = ${apply.anonymizedName}, trade_name = NULL, document_kind = NULL, document_value = NULL,
             state_registration = NULL, state_registration_uf = NULL, municipal_registration = NULL,
             foreign_tax_id = NULL, foreign_tax_id_absence_reason = NULL, buyer_type = NULL,
             taxpayer_indicator = 'nao_contribuinte', email = NULL, phone = NULL, mobile = NULL, birth_date = NULL,
             notes = NULL, tags = '{}'::text[], credit_limit = NULL, credit_status = 'sem_consulta', active = false,
             anonymized_at = ${apply.at.toISOString()}::timestamptz, retention_until = ${apply.partyRetentionUntil}::date,
             updated_by = ${apply.actorId}
       WHERE ${by(scope)} AND id = ${id} AND anonymized_at IS NULL
      RETURNING id::text AS id, name, anonymized_at, retention_until::text AS retention_until
    `);
    const party = updated.rows[0] as { id: string; name: string; anonymized_at: Date | string; retention_until: string | null } | undefined;
    if (!party) throw privacyErrors.alreadyAnonymized();

    for (const record of apply.retention) await insertRetention(tx, scope, record, apply.actorId);

    const purge = await tx.execute(sql`
      SELECT dz23_private.privacy_purge_party_traces(${scope.tenantId}, ${scope.companyId}, ${id}, ${apply.previousDocument?.value ?? null}::text) AS purged
    `);
    const purged = (purge.rows[0] as { purged: { creditChecks?: number; importRows?: number } | string }).purged;
    const counts = typeof purged === 'string' ? JSON.parse(purged) as { creditChecks?: number; importRows?: number } : purged;

    // Funil: contato e observações saem; o título de TODA oportunidade da pessoa vira genérico (F2-FIX10:
    // casar o nome deixava passar o nome parcial, como "Venda Joaquim"). O gatilho recalcula a busca.
    const opportunities = await tx.execute(sql`
      UPDATE public.crm_opportunities
         SET contact_name = NULL, notes = NULL, title = 'Oportunidade de titular anonimizado', updated_by = ${apply.actorId}
       WHERE ${by(scope)} AND party_id = ${id}
    `);
    // F2-FIX11: motivo de perda livre pode citar a pessoa — sai; o motivo padrão da tela fica.
    let lostReasons = 0;
    const lost = await tx.execute(sql`SELECT id::text AS id, lost_reason FROM public.crm_opportunities WHERE ${by(scope)} AND party_id = ${id} AND lost_reason IS NOT NULL`);
    for (const row of lost.rows as Array<{ id: string; lost_reason: string }>) {
      const reason = anonymizedLostReason(row.lost_reason);
      if (reason === row.lost_reason) continue;
      await tx.execute(sql`UPDATE public.crm_opportunities SET lost_reason = ${reason}, updated_by = ${apply.actorId} WHERE ${by(scope)} AND id = ${row.id}::uuid`);
      lostReasons += 1;
    }
    // F2-FIX12: o histórico de etapas guarda cópia do motivo e é só-inserção — a troca passa pela função
    // SECURITY DEFINER (confere a empresa da transação e a pessoa anonimizada); o app segue sem UPDATE.
    const history = await tx.execute(sql`
      SELECT dz23_private.privacy_redact_stage_history(${scope.tenantId}, ${scope.companyId}, ${id},
        ARRAY(SELECT pg_catalog.jsonb_array_elements_text(${JSON.stringify(KEPT_LOST_REASONS_LIST)}::jsonb))) AS redacted
    `);
    const stageHistoryReasons = Number((history.rows[0] as { redacted: number | string }).redacted);
    // F2-FIX16 (I-3/M-4): links públicos dos orçamentos da pessoa revogados; nome, comentário e IP da
    // decisão, e-mail mascarado dos envios e motivo do evento da decisão pelo link redigidos — pela função
    // SECURITY DEFINER (a decisão é final no gatilho e o app não tem UPDATE em eventos nem envios).
    const quoteLinks = await tx.execute(sql`
      SELECT dz23_private.privacy_redact_quote_links(${scope.tenantId}, ${scope.companyId}, ${id}) AS redacted
    `);
    const quoteRedacted = (quoteLinks.rows[0] as { redacted: { links?: number; emails?: number; events?: number } | string }).redacted;
    const quoteCounts = typeof quoteRedacted === 'string' ? JSON.parse(quoteRedacted) as { links?: number; emails?: number; events?: number } : quoteRedacted;
    // F2-FIX10: a cópia antiga da pessoa em workspace_records (E3, trancada pela I3) e o retrato da
    // atividade dela — pela função SECURITY DEFINER (o gatilho dos recursos movidos segue fechado ao app).
    const legacy = await tx.execute(sql`
      SELECT dz23_private.privacy_purge_party_legacy_records(${scope.tenantId}, ${scope.companyId}, ${id}) AS purged
    `);
    const legacyPurged = (legacy.rows[0] as { purged: { legacyRecords?: number; activityEvents?: number } | string }).purged;
    const legacyCounts = typeof legacyPurged === 'string' ? JSON.parse(legacyPurged) as { legacyRecords?: number; activityEvents?: number } : legacyPurged;
    // F3-H1: o financeiro novo — pela função SECURITY DEFINER (pessoa já anonimizada, pedido em aberto, a
    // guarda deste pedido já gravada acima; a exceção às guardas só-inserção/imutáveis vale só dentro dela).
    const financeResult = await tx.execute(sql`
      SELECT dz23_private.f3_anonymize_party_finance(${scope.tenantId}, ${scope.companyId}, ${id}, ${apply.protocol}) AS counts
    `);
    const finance = financeCountsOf((financeResult.rows[0] as { counts: unknown }).counts);
    // F3-FIX4 (H1): boletos do DDA (D6) em que a pessoa é a beneficiária (ligados a ela ou com o documento dela):
    // guarda da classe 1 (F3-GUARDA; nome e documento em privacy_retention_records) e o rótulo no lugar — pela função SECURITY
    // DEFINER da 001750 (mesmas conferências da do financeiro).
    const ddaResult = await tx.execute(sql`
      SELECT dz23_private.f3_anonymize_party_dda(${scope.tenantId}, ${scope.companyId}, ${id}, ${apply.protocol}, ${apply.previousDocument?.value ?? null}::text) AS count
    `);
    finance.ddaBoletos = Number((ddaResult.rows[0] as { count: number | string }).count ?? 0);
    // F4-H5: o fiscal — pela função SECURITY DEFINER da 001390 (pessoa já anonimizada, pedido em aberto): a nota e o XML ficam
    // (o gatilho de guarda não muda); saem o corpo cifrado da 1ª transmissão das notas finais, o e-mail mascarado dos envios ao
    // cliente e o nome/documento das pendências da emissão automática.
    const fiscalResult = await tx.execute(sql`SELECT dz23_private.f4_anonymize_party_fiscal(${scope.tenantId}, ${scope.companyId}, ${id}, ${apply.protocol},
      ${apply.previousName}, ${apply.previousDocument?.value ?? null}::text) AS counts`);
    const fiscal = fiscalCountsOf((fiscalResult.rows[0] as { counts: unknown }).counts);
    // FIX-O11D (REQ-F5-121): o consumidor da venda do PDV — a venda (online e a feita sem internet e sincronizada depois) fica
    // (guarda legal); só a observação livre, onde o caixa pode ter digitado nome, CPF, e-mail ou telefone, tem esses dados trocados
    // (a mesma regra da observação da venda guardada, F2-FIX13). Lê e grava pelas funções SECURITY DEFINER da 20261213001800: o PDV
    // tem RLS por unidade (esta transação não lista unidades) e o corpo guardado da venda offline só muda dentro da exceção da LGPD
    // (só a chave `observations`; a impressão digital da sincronização não muda).
    const pos = await anonymizePartyPos(tx, scope, apply.partyId, apply.protocol, traces, apply.anonymizedName);
    // Vendas: o documento fica (guarda legal); a gravação recalcula o search_text pelo gatilho, para o
    // nome antigo sumir da busca (coluna permitida até em documento travado).
    const sales = await tx.execute(sql`UPDATE public.sales_documents SET updated_by = ${apply.actorId} WHERE ${by(scope)} AND party_id = ${id}`);
    // F2-FIX13: as observações. Orçamento (não fiscal, sem guarda): zeradas; da marca do PDV fica o
    // vendedor e a venda (o nome digitado vira o genérico). Venda e pedido (guardados): o texto fica com
    // nome, documento, e-mail, telefone e endereço trocados. As observações fiscais de documento travado
    // só mudam com a chave local dz23.privacy_sales_redaction (gatilho sales_document_guard, 20261202003000),
    // ligada só em volta destas gravações.
    let salesDocuments = 0;
    const saleRows = await tx.execute(sql`
      SELECT id::text AS id, kind, notes, internal_notes, fiscal_notes FROM public.sales_documents WHERE ${by(scope)} AND party_id = ${id} ORDER BY kind, number
    `);
    await tx.execute(sql`SELECT pg_catalog.set_config('dz23.privacy_sales_redaction', 'on', true)`);
    for (const row of saleRows.rows as Array<{ id: string; kind: 'orcamento' | 'pedido' | 'venda'; notes: string | null; internal_notes: string | null; fiscal_notes: string | null }>) {
      const text = anonymizedSalesDocumentText({ kind: row.kind, notes: row.notes, internalNotes: row.internal_notes, fiscalNotes: row.fiscal_notes }, traces, apply.anonymizedName);
      if (text.notes === row.notes && text.internalNotes === row.internal_notes && text.fiscalNotes === row.fiscal_notes) continue;
      await tx.execute(sql`
        UPDATE public.sales_documents
           SET notes = ${text.notes}, internal_notes = ${text.internalNotes}, fiscal_notes = ${text.fiscalNotes}, updated_by = ${apply.actorId}
         WHERE ${by(scope)} AND id = ${row.id}::uuid
      `);
      salesDocuments += 1;
    }
    await tx.execute(sql`SELECT pg_catalog.set_config('dz23.privacy_sales_redaction', '', true)`);
    // F2-FIX11: contratos. Com guarda (cobrança gerada): o texto fica com o nome e o documento trocados
    // pelo genérico. Sem guarda (ou que o plano não conhecia): termos só com o que não identifica e
    // observações apagadas. O carimbo anda junto (FIX-REV-D): tela aberta antes não devolve o texto apagado. Toda gravação recalcula a busca (search_text usa as observações).
    const retainedContracts = new Set(apply.contracts.retainedIds);
    const contractRows = await tx.execute(sql`SELECT id::text AS id, terms, notes FROM public.sales_contracts WHERE ${by(scope)} AND party_id = ${id} ORDER BY number`);
    for (const row of contractRows.rows as Array<{ id: string; terms: unknown; notes: string | null }>) {
      const retained = retainedContracts.has(row.id);
      const terms = retained ? redactPartyTraces(row.terms, traces, apply.anonymizedName) : erasedContractTerms(row.terms);
      const notes = retained && row.notes !== null ? redactPartyTraces(row.notes, traces, apply.anonymizedName) as string : null;
      await tx.execute(sql`
        UPDATE public.sales_contracts
           SET terms = ${terms === null || terms === undefined ? null : JSON.stringify(terms)}::jsonb, notes = ${notes}, updated_by = ${apply.actorId},
               updated_at = GREATEST(pg_catalog.now(), updated_at + interval '1 microsecond')
         WHERE ${by(scope)} AND id = ${row.id}::uuid
      `);
    }
    // F2-FIX13: a observação do reajuste (texto livre, pode citar a pessoa) sai de todo contrato dela.
    const adjustments = await tx.execute(sql`
      UPDATE public.sales_contract_adjustments a
         SET note = NULL, updated_at = now(), updated_by = ${apply.actorId}
       WHERE a.tenant_id = ${scope.tenantId} AND a.company_id = ${scope.companyId} AND a.note IS NOT NULL
         AND EXISTS (SELECT 1 FROM public.sales_contracts c
                      WHERE c.tenant_id = a.tenant_id AND c.company_id = a.company_id AND c.id = a.contract_id AND c.party_id = ${id})
    `);

    return {
      party: { id: party.id, name: party.name, anonymizedAt: iso(party.anonymized_at), retentionUntil: party.retention_until },
      cleared: {
        addresses: rowCount(addresses),
        contacts: rowCount(contacts),
        creditChecks: Number(counts.creditChecks ?? 0),
        importRows: Number(counts.importRows ?? 0),
        opportunities: rowCount(opportunities),
        refreshedSearch: rowCount(sales) + contractRows.rows.length,
        legacyRecords: Number(legacyCounts.legacyRecords ?? 0),
        legacyActivityEvents: Number(legacyCounts.activityEvents ?? 0),
        contracts: contractRows.rows.length,
        lostReasons,
        stageHistoryReasons,
        salesDocuments,
        contractAdjustments: rowCount(adjustments),
        quoteLinks: Number(quoteCounts.links ?? 0),
        quoteEmails: Number(quoteCounts.emails ?? 0),
        quoteDecisionEvents: Number(quoteCounts.events ?? 0),
        finance,
        fiscal,
        pos,
      },
    };
  }

  /** F2-FIX13: o que identifica a pessoa no texto livre (cadastro, contatos e endereços, antes de apagar). */
  private async partyTraces(tx: DatabaseTransaction, scope: SubjectScope, apply: AnonymizationApply): Promise<PartyTraces> {
    const id = sql`${apply.partyId}::uuid`;
    const party = (await tx.execute(sql`SELECT email, phone, mobile FROM public.parties WHERE ${by(scope)} AND id = ${id}`)).rows[0] as
      { email: string | null; phone: string | null; mobile: string | null } | undefined;
    const contacts = (await tx.execute(sql`SELECT email, phone FROM public.party_contacts WHERE ${by(scope)} AND party_id = ${id}`)).rows as
      Array<{ email: string | null; phone: string | null }>;
    // F2-FIX17: o endereço inteiro (complemento, bairro, cidade, UF e código IBGE), não só rua, número e CEP.
    const addresses = (await tx.execute(sql`
      SELECT street, number, postal_code, complement, district, city, state, city_ibge
        FROM public.party_addresses WHERE ${by(scope)} AND party_id = ${id}
    `)).rows as Array<{
      street: string | null; number: string | null; postal_code: string | null; complement: string | null;
      district: string | null; city: string | null; state: string | null; city_ibge: string | null;
    }>;
    const present = (values: Array<string | null | undefined>) => values.filter((value): value is string => typeof value === 'string' && value.trim() !== '');
    return {
      name: apply.previousName,
      document: apply.previousDocument,
      emails: present([party?.email, ...contacts.map((contact) => contact.email)]),
      phones: present([party?.phone, party?.mobile, ...contacts.map((contact) => contact.phone)]),
      addresses: addresses.map((address) => ({
        street: address.street, number: address.number, postalCode: address.postal_code, complement: address.complement,
        district: address.district, city: address.city, state: address.state, cityIbge: address.city_ibge,
      })),
    };
  }
}

/** F3-GUARDA: text[] do Postgres (o driver já devolve array; texto '{a,b}' por garantia). */
function textArray(value: string[] | string | null): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  if (typeof value !== 'string' || value.length < 2) return [];
  return value.slice(1, -1).split(',').map((item) => item.replace(/^"|"$/gu, '')).filter((item) => item !== '' && item !== 'NULL');
}

function rowCount(result: unknown): number {
  const count = (result as { rowCount?: number | null }).rowCount;
  return typeof count === 'number' ? count : 0;
}

/** F3-H1: as contagens devolvidas pela função do financeiro (campo ausente = 0). */
function financeCountsOf(raw: unknown): FinanceAnonymizationCounts {
  const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Partial<Record<keyof FinanceAnonymizationCounts, unknown>> | null;
  const counts = { ...EMPTY_FINANCE_COUNTS };
  for (const key of Object.keys(counts) as Array<keyof FinanceAnonymizationCounts>) counts[key] = Number(parsed?.[key] ?? 0);
  return counts;
}

/** F4-H5: as contagens devolvidas pela função do fiscal (campo ausente = 0). */
function fiscalCountsOf(raw: unknown): FiscalAnonymizationCounts {
  const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Partial<Record<keyof FiscalAnonymizationCounts, unknown>> | null;
  const counts = { ...EMPTY_FISCAL_COUNTS };
  for (const key of Object.keys(counts) as Array<keyof FiscalAnonymizationCounts>) counts[key] = Number(parsed?.[key] ?? 0);
  return counts;
}

/**
 * FIX-O11D (REQ-F5-121): as ordens de serviço em que a pessoa é a cliente, para a exportação (só dela; RLS por empresa). Dados da
 * OS, itens, checklist, o aceite e a lista das fotos e do traço da assinatura só pela referência (id, tipo, SHA-256, tamanho) — o
 * caminho do arquivo no armazenamento (`object_key`) nunca sai; o arquivo é entregue sob pedido. FIX-PEND-88: `purgedAt` = quando o arquivo
 * foi apagado ao fim da guarda (5 anos depois do fechamento da OS).
 */
async function loadServiceOrdersExport(tx: DatabaseTransaction, scope: SubjectScope, partyId: string): Promise<ExportServiceOrder[]> {
  const orders = await tx.execute(sql`
    SELECT o.id::text AS id, o.number, o.status, o.equipment_description, o.equipment_serial, o.reported_issue, o.diagnosis,
           o.total_cents::text AS total_cents, o.cancel_reason, o.created_at, o.updated_at
      FROM public.service_orders AS o
     WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.customer_party_id = ${partyId}::uuid
     ORDER BY o.sequence_number`);
  const list = orders.rows as Array<{
    id: string; number: string; status: string; equipment_description: string | null; equipment_serial: string | null; reported_issue: string;
    diagnosis: string | null; total_cents: string; cancel_reason: string | null; created_at: Date | string; updated_at: Date | string;
  }>;
  if (list.length === 0) return [];
  const ids = sql`ARRAY[${sql.join(list.map((order) => sql`${order.id}::uuid`), sql`, `)}]`;
  const of = sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND service_order_id = ANY(${ids})`;
  const items = await tx.execute(sql`
    SELECT service_order_id::text AS order_id, kind, description, (qty * 1000)::bigint::text AS qty_milli, unit_price_cents::text AS unit_price_cents,
           discount_cents::text AS discount_cents, total_cents::text AS total_cents
      FROM public.service_order_items WHERE ${of} ORDER BY service_order_id, position`);
  const checklist = await tx.execute(sql`
    SELECT service_order_id::text AS order_id, item_label, item_type, answer_bool, answer_text, answer_number::text AS answer_number, answered_at
      FROM public.service_order_checklist_answers WHERE ${of} ORDER BY service_order_id, answered_at, item_key`);
  const acceptances = await tx.execute(sql`
    SELECT service_order_id::text AS order_id, kind, signer_name, signer_document, signed_at, content_sha256,
           signature_attachment_id::text AS signature_attachment_id, anonymized_at
      FROM public.service_order_acceptances WHERE ${of}`);
  const attachments = await tx.execute(sql`
    SELECT service_order_id::text AS order_id, id::text AS id, kind, mime_type, size_bytes::text AS size_bytes, sha256, created_at, removed_at, purged_at
      FROM public.service_order_attachments WHERE ${of} ORDER BY service_order_id, created_at, id`);
  const byOrder = <T extends { order_id: string }>(rows: unknown[]): Map<string, T[]> => {
    const map = new Map<string, T[]>();
    for (const row of rows as T[]) map.set(row.order_id, [...(map.get(row.order_id) ?? []), row]);
    return map;
  };
  const itemsOf = byOrder<{ order_id: string; kind: string; description: string; qty_milli: string; unit_price_cents: string; discount_cents: string; total_cents: string }>(items.rows);
  const checklistOf = byOrder<{ order_id: string; item_label: string; item_type: string; answer_bool: boolean | null; answer_text: string | null; answer_number: string | null; answered_at: Date | string }>(checklist.rows);
  const acceptanceOf = byOrder<{ order_id: string; kind: string; signer_name: string; signer_document: string | null; signed_at: Date | string; content_sha256: string; signature_attachment_id: string | null; anonymized_at: Date | string | null }>(acceptances.rows);
  const attachmentsOf = byOrder<{ order_id: string; id: string; kind: string; mime_type: string; size_bytes: string; sha256: string; created_at: Date | string; removed_at: Date | string | null; purged_at: Date | string | null }>(attachments.rows);
  return list.map((order): ExportServiceOrder => {
    const acceptance = acceptanceOf.get(order.id)?.[0];
    return {
      id: order.id, number: order.number, status: order.status, equipmentDescription: order.equipment_description, equipmentSerial: order.equipment_serial,
      reportedIssue: order.reported_issue, diagnosis: order.diagnosis, totalCents: Number(order.total_cents), cancelReason: order.cancel_reason,
      createdAt: iso(order.created_at), updatedAt: iso(order.updated_at),
      items: (itemsOf.get(order.id) ?? []).map((item) => ({
        kind: item.kind, description: item.description, qtyMilli: Number(item.qty_milli), unitPriceCents: Number(item.unit_price_cents),
        discountCents: Number(item.discount_cents), totalCents: Number(item.total_cents),
      })),
      checklist: (checklistOf.get(order.id) ?? []).map((answer) => ({
        itemLabel: answer.item_label, itemType: answer.item_type,
        answer: answer.answer_bool ?? answer.answer_text ?? (answer.answer_number === null ? null : Number(answer.answer_number)),
        answeredAt: iso(answer.answered_at),
      })),
      acceptance: acceptance ? {
        kind: acceptance.kind, signerName: acceptance.signer_name, signerDocument: acceptance.signer_document, signedAt: iso(acceptance.signed_at),
        contentSha256: acceptance.content_sha256, signatureAttachmentId: acceptance.signature_attachment_id, anonymizedAt: isoOrNull(acceptance.anonymized_at),
      } : null,
      attachments: (attachmentsOf.get(order.id) ?? []).map((attachment) => ({
        id: attachment.id, kind: attachment.kind, mimeType: attachment.mime_type, sizeBytes: Number(attachment.size_bytes), sha256: attachment.sha256,
        createdAt: iso(attachment.created_at), removedAt: isoOrNull(attachment.removed_at), purgedAt: isoOrNull(attachment.purged_at),
      })),
    };
  });
}

/** FIX-O11D: uma observação livre do PDV lida pela função da 001800 (venda do PDV ou corpo guardado da venda offline). */
type PosConsumerText = { source: 'pos_sale' | 'pos_offline_sale' | 'pos_offline_approval'; id: string; observations: string };

/**
 * FIX-O11D (REQ-F5-121): anonimização do consumidor da venda do PDV (online e offline sincronizada). Lê as observações da pessoa
 * pela função SECURITY DEFINER (vê todas as unidades da empresa), troca nome, documento, e-mail, telefone e endereço com a mesma
 * regra da venda guardada (`redactPartyTraces`, F2-FIX13) e grava só as que mudaram pela outra função (mesmas conferências: empresa
 * da transação, pessoa já anonimizada por este protocolo e pedido em aberto). A venda e o corpo guardado (fora a observação) ficam.
 */
async function anonymizePartyPos(
  tx: DatabaseTransaction, scope: SubjectScope, partyId: string, protocol: string, traces: PartyTraces, replacement: string,
): Promise<PosAnonymizationCounts> {
  const read = await tx.execute(sql`
    SELECT dz23_private.f5_privacy_pos_consumer_texts(${scope.tenantId}, ${scope.companyId}, ${partyId}::uuid, ${protocol}) AS found`);
  const raw = (read.rows[0] as { found: unknown }).found;
  const found = (typeof raw === 'string' ? JSON.parse(raw) : raw) as { posSales?: number; offlineSales?: number; texts?: PosConsumerText[] } | null;
  const changes = (found?.texts ?? [])
    .map((item) => {
      const redacted = redactPartyTraces(item.observations, traces, replacement) as string;
      // O motivo da decisão cabe em 500 letras na tabela.
      return { ...item, observations: item.source === 'pos_offline_approval' ? redacted.slice(0, 500) : redacted, before: item.observations };
    })
    .filter((item) => item.observations !== item.before)
    .map(({ source, id, observations }) => ({ source, id, observations }));
  const applied = await tx.execute(sql`
    SELECT dz23_private.f5_anonymize_party_pos(${scope.tenantId}, ${scope.companyId}, ${partyId}::uuid, ${protocol}, ${JSON.stringify(changes)}::jsonb) AS counts`);
  const rawCounts = (applied.rows[0] as { counts: unknown }).counts;
  const counts = (typeof rawCounts === 'string' ? JSON.parse(rawCounts) : rawCounts) as Partial<Record<'posSalesRedacted' | 'offlineSalesRedacted' | 'approvalNotesRedacted', unknown>> | null;
  return {
    ...EMPTY_POS_COUNTS,
    posSales: Number(found?.posSales ?? 0),
    offlineSales: Number(found?.offlineSales ?? 0),
    posSalesRedacted: Number(counts?.posSalesRedacted ?? 0),
    offlineSalesRedacted: Number(counts?.offlineSalesRedacted ?? 0),
    approvalNotesRedacted: Number(counts?.approvalNotesRedacted ?? 0),
  };
}

/** F4-H5: notas em trânsito na autoridade (o corpo cifrado ainda pode servir ao reenvio): recusam a anonimização. */
const FISCAL_IN_TRANSIT: ReadonlySet<string> = new Set(['rascunho', 'enviando', 'processando', 'situacao_incerta', 'em_contingencia', 'cancelamento_pendente']);

/**
 * F4-H5: o fiscal da pessoa para a exportação (só dela): as notas v2 em que é a destinatária (com os arquivos guardados, entregues
 * sob pedido pelo arquivo fiscal), as notas que ela emitiu contra a empresa (recebidas, pelo documento) e os envios da nota a ela
 * (e-mail só mascarado). Escopo que não é uuid (as tabelas fiscais guardam uuid) não tem nada fiscal.
 */
async function loadFiscalExport(tx: DatabaseTransaction, scope: SubjectScope, partyId: string, document: string | null): Promise<ExportFiscal> {
  if (!UUID.test(scope.tenantId) || !UUID.test(scope.companyId)) return { documents: [], received: [], deliveries: [] };
  const where = sql`d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND d.model_version = 2 AND d.recipient_party_id = ${partyId}::uuid`;
  const documents = await tx.execute(sql`
    SELECT d.id::text AS id, d.type, d.purpose, d.canonical_status AS status, d.number, d.series, d.access_key, d.fact_date::text AS fact_date,
           d.authorized_at, d.document_cents::text AS document_cents, d.environment
      FROM public.fiscal_documents AS d WHERE ${where} ORDER BY d.fact_date, d.created_at, d.id`);
  const files = await tx.execute(sql`
    SELECT f.id::text AS id, f.document_id::text AS document_id, f.kind FROM public.fiscal_document_files AS f
     WHERE f.tenant_id = ${scope.tenantId}::uuid AND f.company_id = ${scope.companyId}::uuid
       AND f.document_id IN (SELECT d.id FROM public.fiscal_documents AS d WHERE ${where})
     ORDER BY f.document_id, f.kind, f.id`);
  const filesOf = new Map<string, Array<{ id: string; kind: string }>>();
  for (const row of files.rows as Array<{ id: string; document_id: string; kind: string }>) {
    filesOf.set(row.document_id, [...(filesOf.get(row.document_id) ?? []), { id: row.id, kind: row.kind }]);
  }
  const deliveries = await tx.execute(sql`
    SELECT x.document_id::text AS document_id, x.recipient_mask, x.outcome, x.created_at FROM public.fiscal_deliveries AS x
     WHERE x.tenant_id = ${scope.tenantId}::uuid AND x.company_id = ${scope.companyId}::uuid AND x.recipient_kind = 'cliente'
       AND x.document_id IN (SELECT d.id FROM public.fiscal_documents AS d WHERE ${where})
     ORDER BY x.created_at, x.id`);
  const compact = (document ?? '').replace(/[^0-9A-Za-z]/gu, '').toUpperCase();
  const received = compact.length >= 11 ? await tx.execute(sql`
    SELECT r.id::text AS id, r.access_key, r.issuer_name, r.total_cents::text AS total_cents, r.issued_at FROM public.fiscal_received_documents AS r
     WHERE r.tenant_id = ${scope.tenantId}::uuid AND r.company_id = ${scope.companyId}::uuid AND r.issuer_cnpj = ${compact}
     ORDER BY r.issued_at NULLS LAST, r.id`) : { rows: [] };
  return {
    documents: (documents.rows as Array<{ id: string; type: string; purpose: string; status: string; number: string | null; series: string | null; access_key: string | null;
      fact_date: string; authorized_at: Date | string | null; document_cents: string; environment: string | null }>).map((row) => ({
      id: row.id, type: row.type, purpose: row.purpose, status: row.status, number: row.number, series: row.series, accessKey: row.access_key, factDate: row.fact_date,
      authorizedAt: isoOrNull(row.authorized_at), totalCents: Number(row.document_cents), environment: row.environment, files: filesOf.get(row.id) ?? [],
    })),
    received: (received.rows as Array<{ id: string; access_key: string; issuer_name: string | null; total_cents: string | null; issued_at: Date | string | null }>).map((row) => ({
      id: row.id, accessKey: row.access_key, issuerName: row.issuer_name, totalCents: row.total_cents === null ? null : Number(row.total_cents), issuedAt: isoOrNull(row.issued_at),
    })),
    deliveries: (deliveries.rows as Array<{ document_id: string; recipient_mask: string; outcome: string; created_at: Date | string }>).map((row) => ({
      documentId: row.document_id, recipientMask: row.recipient_mask, outcome: row.outcome, sentAt: iso(row.created_at),
    })),
  };
}

/** F3-FIX7a: documento sem máscara (só letras e dígitos, maiúsculas), dos dois lados; curto demais = nenhum. */
function compactDocument(value: string | null): string | null {
  const compact = (value ?? '').toUpperCase().replace(/[^0-9A-Z]/gu, '');
  return compact.length >= 8 ? compact : null;
}

const BANK_LINE_DOCUMENT = sql`pg_catalog.regexp_replace(pg_catalog.upper(COALESCE(t.counterparty_document, '')), '[^0-9A-Z]', '', 'g')`;

/** Linha `t` conciliada (sem desfazer) com baixa ou título da pessoa. */
function reconciledWithParty(partyId: string): SQL {
  return sql`EXISTS (
      SELECT 1 FROM public.fin_reconciliations rc
        JOIN public.fin_reconciliation_items ri ON ri.tenant_id = rc.tenant_id AND ri.company_id = rc.company_id AND ri.reconciliation_id = rc.id
        LEFT JOIN public.fin_settlements s ON s.tenant_id = ri.tenant_id AND s.company_id = ri.company_id AND s.id = ri.settlement_id
        LEFT JOIN public.fin_installments i ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.id = s.installment_id
        JOIN public.fin_documents d ON d.tenant_id = rc.tenant_id AND d.company_id = rc.company_id AND d.id = COALESCE(ri.document_id, i.document_id)
       WHERE rc.tenant_id = t.tenant_id AND rc.company_id = t.company_id AND rc.bank_transaction_id = t.id AND d.party_id = ${partyId}::uuid
         AND NOT EXISTS (SELECT 1 FROM public.fin_reconciliation_undos u WHERE u.tenant_id = rc.tenant_id AND u.company_id = rc.company_id AND u.reconciliation_id = rc.id))`;
}

/** Linha `t` sem documento com o nome igual ao dado (sem caixa e sem acento). */
function sameNameWithoutDocument(name: string | null): SQL {
  return sql`(${name}::text IS NOT NULL AND pg_catalog.btrim(COALESCE(t.counterparty_name, '')) <> ''
        AND dz23_private.search_normalize(t.counterparty_name) = dz23_private.search_normalize(${name}::text)
        AND ${BANK_LINE_DOCUMENT} = '')`;
}

/**
 * F3-FIX7a: há na empresa OUTRA pessoa com o mesmo nome — no cadastro ou já anonimizada (o nome antigo dela
 * está no registro de guarda). Com homônimo, uma linha só com o nome pode ser de qualquer um dos dois.
 */
function homonymOf(scope: SubjectScope, partyId: string, name: string | null): SQL {
  return sql`(EXISTS (SELECT 1 FROM public.parties p
                 WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id <> ${partyId}::uuid
                   AND dz23_private.search_normalize(p.name) = dz23_private.search_normalize(${name}::text))
       OR EXISTS (SELECT 1 FROM public.privacy_retention_records r
                   WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.party_id IS DISTINCT FROM ${partyId}::uuid
                     AND dz23_private.search_normalize(r.retained_name) = dz23_private.search_normalize(${name}::text)))`;
}

/**
 * F3-H1 / F3-FIX7a: linhas de extrato da pessoa (empresa explícita).
 *   - `export` (o que vai para o titular): SÓ pelo documento da contraparte igual ao dela ou pela conciliação
 *     (não desfeita) com baixa ou título dela. Nome igual não basta: a linha sem documento pode ser de um
 *     homônimo ou de alguém fora do cadastro, e a exportação entregaria dado de terceiro.
 *   - `anonymize` (o que é mascarado e guardado): o mesmo, mais a linha sem documento com o nome igual ao dela
 *     QUANDO não há outra pessoa com esse nome na empresa (nem no cadastro, nem já anonimizada). Com homônimo a
 *     linha fica como está (contada em `ambiguousBankTransactions`), porque mascarar destruiria dado de outra pessoa.
 * Uma linha com documento de outra pessoa nunca entra pelo nome.
 */
function partyBankTransactions(scope: SubjectScope, partyId: string, name: string | null, documentValue: string | null, mode: 'export' | 'anonymize'): SQL {
  const document = compactDocument(documentValue);
  const byName = mode === 'anonymize'
    ? sql`OR (${sameNameWithoutDocument(name)} AND NOT ${homonymOf(scope, partyId, name)})`
    : sql``;
  return sql`t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND (
    (${document}::text IS NOT NULL AND ${BANK_LINE_DOCUMENT} = ${document}::text)
    OR ${reconciledWithParty(partyId)}
    ${byName}
  )`;
}

/** F3-H1: a seção `finance` da exportação, só da pessoa (empresa explícita além do RLS). */
async function loadFinanceExport(tx: DatabaseTransaction, scope: SubjectScope, partyId: string, documentValue: string | null): Promise<ExportFinance> {
  const id = sql`${partyId}::uuid`;
  const ofParty = sql`d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.party_id = ${id}`;
  const titles = (await tx.execute(sql`
    SELECT d.id::text AS id, d.direction, d.description, d.document_number, d.competence_date::text AS competence_date, d.status,
           d.total_cents::text AS total_cents, d.retention_until::text AS retention_until
      FROM public.fin_documents d WHERE ${ofParty} ORDER BY d.competence_date, d.id
  `)).rows as Array<{ id: string; direction: 'receber' | 'pagar'; description: string; document_number: string | null; competence_date: string; status: string; total_cents: string; retention_until: string | null }>;
  const installments = (await tx.execute(sql`
    SELECT i.id::text AS id, i.document_id::text AS document_id, i.number, i.due_date::text AS due_date, i.amount_cents::text AS amount_cents,
           i.paid_cents::text AS paid_cents, i.status
      FROM public.fin_installments i
      JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
     WHERE ${ofParty} ORDER BY i.document_id, i.number
  `)).rows as Array<{ id: string; document_id: string; number: number; due_date: string; amount_cents: string; paid_cents: string; status: string }>;
  const settlements = (await tx.execute(sql`
    SELECT s.id::text AS id, s.installment_id::text AS installment_id, s.kind, s.paid_on::text AS paid_on, s.total_cents::text AS total_cents, s.method
      FROM public.fin_settlements s
      JOIN public.fin_installments i ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.id = s.installment_id
      JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
     WHERE ${ofParty} ORDER BY s.paid_on, s.created_at, s.id
  `)).rows as Array<{ id: string; installment_id: string; kind: 'baixa' | 'estorno'; paid_on: string; total_cents: string; method: string }>;
  const charges = (await tx.execute(sql`
    SELECT c.id::text AS id, c.installment_id::text AS installment_id, c.kind, c.status, c.amount_cents::text AS amount_cents,
           c.due_date::text AS due_date, c.paid_at, c.payer
      FROM public.fin_charges c
      JOIN public.fin_installments i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.installment_id
      JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
     WHERE ${ofParty} ORDER BY c.created_at, c.id
  `)).rows as Array<{ id: string; installment_id: string; kind: string; status: string; amount_cents: string; due_date: string | null; paid_at: Date | string | null; payer: Record<string, unknown> }>;
  const mandates = (await tx.execute(sql`
    SELECT m.id::text AS id, m.status, m.frequency, m.start_date::text AS start_date, m.end_date::text AS end_date, m.authorized_at, m.cancelled_at
      FROM public.fin_pix_mandates m
     WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.party_id = ${id}
     ORDER BY m.created_at, m.id
  `)).rows as Array<{ id: string; status: string; frequency: string; start_date: string; end_date: string | null; authorized_at: Date | string | null; cancelled_at: Date | string | null }>;
  // Extrato da pessoa (F3-FIX7a: só documento ou conciliação, nunca só o nome): o de agora e o já mascarado pela
  // anonimização dela — este só quando a guarda prova o vínculo (documento da linha guardado) ou a conciliação continua.
  const transactions = (await tx.execute(sql`
    SELECT t.id::text AS id, t.posted_on::text AS posted_on, t.amount_cents::text AS amount_cents, t.description, t.counterparty_name, t.counterparty_document
      FROM public.fin_bank_transactions t
     WHERE (${partyBankTransactions(scope, partyId, null, documentValue, 'export')})
        OR (t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND EXISTS (
              SELECT 1 FROM public.privacy_retention_records r
               WHERE r.tenant_id = t.tenant_id AND r.company_id = t.company_id AND r.party_id = ${id}
                 AND r.source = 'fin_bank_transaction' AND r.source_id = t.id::text
                 AND (r.retained_document_value IS NOT NULL OR ${reconciledWithParty(partyId)})))
     ORDER BY t.posted_on, t.id
  `)).rows as Array<{ id: string; posted_on: string; amount_cents: string; description: string; counterparty_name: string | null; counterparty_document: string | null }>;
  return {
    titles: titles.map((row) => ({
      id: row.id, direction: row.direction, description: row.description, documentNumber: row.document_number, competenceDate: row.competence_date,
      status: row.status, totalCents: Number(row.total_cents), retentionUntil: row.retention_until,
      installments: installments.filter((item) => item.document_id === row.id).map((item) => ({
        id: item.id, number: Number(item.number), dueDate: item.due_date, amountCents: Number(item.amount_cents), paidCents: Number(item.paid_cents), status: item.status,
      })),
    })),
    settlements: settlements.map((row) => ({ id: row.id, installmentId: row.installment_id, kind: row.kind, paidOn: row.paid_on, totalCents: Number(row.total_cents), method: row.method })),
    charges: charges.map((row) => ({
      id: row.id, installmentId: row.installment_id, kind: row.kind, status: row.status, amountCents: Number(row.amount_cents), dueDate: row.due_date,
      paidAt: isoOrNull(row.paid_at), payer: row.payer,
    })),
    dunningMessages: await loadDunningMessages(tx, scope, partyId),
    pixMandates: mandates.map((row) => ({
      id: row.id, status: row.status, frequency: row.frequency, startDate: row.start_date, endDate: row.end_date,
      authorizedAt: isoOrNull(row.authorized_at), cancelledAt: isoOrNull(row.cancelled_at),
    })),
    bankTransactions: transactions.map((row) => ({
      id: row.id, postedOn: row.posted_on, amountCents: Number(row.amount_cents), description: row.description,
      counterpartyName: row.counterparty_name, counterpartyDocument: row.counterparty_document,
    })),
  };
}

/** F3-H1: mensagens da régua (E7) das parcelas da pessoa — só canal, situação e envio. Sem a tabela: nenhuma. */
async function loadDunningMessages(tx: DatabaseTransaction, scope: SubjectScope, partyId: string): Promise<ExportFinance['dunningMessages']> {
  const exists = (await tx.execute(sql`SELECT pg_catalog.to_regclass('public.fin_dunning_messages') IS NOT NULL AS ok`)).rows[0] as { ok: boolean };
  if (!exists.ok) return [];
  const rows = (await tx.execute(sql`
    SELECT m.channel, m.status, m.sent_at
      FROM public.fin_dunning_messages m
      JOIN public.fin_installments i ON i.tenant_id = m.tenant_id AND i.company_id = m.company_id AND i.id = m.installment_id
      JOIN public.fin_documents d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
     WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND d.party_id = ${partyId}::uuid
     ORDER BY m.scheduled_for, m.id
  `)).rows as Array<{ channel: string; status: string; sent_at: Date | string | null }>;
  return rows.map((row) => ({ channel: row.channel, status: row.status, sentAt: isoOrNull(row.sent_at) }));
}

async function insertRetention(tx: DatabaseTransaction, scope: SubjectScope, record: RetentionRecord, actorId: string): Promise<void> {
  await tx.execute(sql`
    INSERT INTO public.privacy_retention_records (
      tenant_id, company_id, request_id, party_id, source, source_id, retained_name,
      retained_document_kind, retained_document_value, retention_until, legal_basis, policy_class, policy_version, created_by, updated_by
    ) VALUES (
      ${scope.tenantId}, ${scope.companyId}, ${record.requestId}::uuid, ${record.partyId}::uuid, ${record.source}, ${record.sourceId},
      ${record.retainedName}, ${record.retainedDocument?.kind ?? null}, ${record.retainedDocument?.value ?? null},
      ${record.retentionUntil}::date, ${record.legalBasis}, ${record.policyClass}, ${record.policyVersion}, ${actorId}, ${actorId}
    )
  `);
}

export function drizzlePrivacySubjectsStore(database: DatabaseService): DrizzlePrivacySubjectsStore {
  return new DrizzlePrivacySubjectsStore(database);
}

/* ------------------------------------------------------------------------------------------------
 * Memória (app de teste)
 * ---------------------------------------------------------------------------------------------- */

export interface InMemoryPrivacySubjectsOptions {
  parties: PartiesRepository<unknown>;
  /** Títulos da pessoa, só para a exportação em memória (padrão: nenhum). F3-FIX7a: a anonimização usa `finance`. */
  receivables?: (scope: SubjectScope, partyId: string) => Promise<ReceivableSnapshot[]>;
  /** Vendas da pessoa (padrão: nenhuma). */
  sales?: (scope: SubjectScope, partyId: string) => Promise<SaleSnapshot[]>;
  /** F2-FIX11: contratos da pessoa (padrão: nenhum). */
  contracts?: (scope: SubjectScope, partyId: string) => Promise<ContractSnapshot[]>;
  /** F3-H1: o financeiro novo da pessoa (padrão: nada). */
  finance?: (scope: SubjectScope, partyId: string) => Promise<FinanceSnapshot>;
  /** F4-H5: as notas da pessoa (padrão: nenhuma). */
  fiscal?: (scope: SubjectScope, partyId: string) => Promise<FiscalSnapshot>;
}

type StoredRequest = { scopeKey: string; request: SubjectRequest; idempotencyKey: string | null };

function scopeKey(scope: SubjectScope): string {
  return JSON.stringify([scope.tenantId, scope.companyId]);
}

/**
 * Pedidos e guarda em memória sobre as pessoas em memória. `tx` é ignorado; dentro de `transaction()`
 * o que falhar desfaz pedidos e guarda (como o ROLLBACK). O cadastro anonimizado muda pelo próprio
 * repositório de pessoas (fora do snapshot daqui: a anonimização só grava depois de validar tudo).
 */
export class InMemoryPrivacySubjectsStore implements PrivacySubjectsStore<unknown> {
  readonly memory: { requests: StoredRequest[]; retention: RetentionRecord[]; anonymized: Map<string, string>; holds: Array<{ scopeKey: string; hold: LegalHold }>; suspensions: Map<string, EraseSuspension> } =
    { requests: [], retention: [], anonymized: new Map(), holds: [], suspensions: new Map() };
  private lastTick = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: InMemoryPrivacySubjectsOptions) {}

  transaction<T>(_scope: SubjectScope, work: (tx: unknown) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const snapshot = structuredClone({ requests: this.memory.requests, retention: this.memory.retention, holds: this.memory.holds, suspensions: this.memory.suspensions });
      try {
        return await work({});
      } catch (error) {
        this.memory.requests.splice(0, this.memory.requests.length, ...snapshot.requests);
        this.memory.retention.splice(0, this.memory.retention.length, ...snapshot.retention);
        this.memory.holds = snapshot.holds;
        this.memory.suspensions = snapshot.suspensions;
        throw error;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  auditTransaction(): undefined {
    return undefined;
  }

  async nextProtocolNumber(_tx: unknown, scope: SubjectScope, year: number): Promise<number> {
    const prefix = `LGPD-${year}-`;
    return this.memory.requests.filter((row) => row.scopeKey === scopeKey(scope) && row.request.protocol.startsWith(prefix)).length + 1;
  }

  async findByIdempotencyKey(_tx: unknown, scope: SubjectScope, idempotencyKey: string): Promise<SubjectRequest | null> {
    const row = this.memory.requests.find((item) => item.scopeKey === scopeKey(scope) && item.idempotencyKey === idempotencyKey);
    return row ? structuredClone(row.request) : null;
  }

  async insertRequest(_tx: unknown, scope: SubjectScope, request: NewSubjectRequest): Promise<SubjectRequest> {
    if (request.idempotencyKey && this.memory.requests.some((item) => item.scopeKey === scopeKey(scope) && item.idempotencyKey === request.idempotencyKey)) {
      throw Object.assign(new Error('duplicate key'), { code: '23505' });
    }
    const at = request.openedAt.toISOString();
    const stored: SubjectRequest = {
      id: request.id,
      protocol: request.protocol,
      partyId: request.partyId,
      requesterName: request.requesterName,
      channel: request.channel,
      type: request.type,
      status: 'aberto',
      details: request.details,
      openedAt: at,
      dueAt: request.dueAt.toISOString(),
      response: null,
      legalBasis: null,
      completedAt: null,
      completedBy: null,
      createdBy: request.actorId,
      createdAt: at,
      updatedAt: at,
    };
    this.memory.requests.push({ scopeKey: scopeKey(scope), request: stored, idempotencyKey: request.idempotencyKey });
    return structuredClone(stored);
  }

  async getRequest(_tx: unknown, scope: SubjectScope, id: string): Promise<SubjectRequest | null> {
    const row = this.memory.requests.find((item) => item.scopeKey === scopeKey(scope) && item.request.id === id);
    return row ? this.view(row.request) : null;
  }

  async closeRequest(_tx: unknown, scope: SubjectScope, id: string, close: SubjectRequestClose): Promise<SubjectRequest> {
    const row = this.memory.requests.find((item) => item.scopeKey === scopeKey(scope) && item.request.id === id);
    if (!row || (row.request.status !== 'aberto' && row.request.status !== 'em_andamento')) throw privacyErrors.requestClosed();
    row.request = {
      ...row.request,
      status: close.status,
      response: close.response,
      legalBasis: close.legalBasis ?? row.request.legalBasis,
      partyId: row.request.partyId ?? close.partyId ?? null,
      completedAt: close.at.toISOString(),
      completedBy: close.actorId,
      updatedAt: close.at.toISOString(),
    };
    return structuredClone(row.request);
  }

  async startRequest(_tx: unknown, scope: SubjectScope, id: string, input: { partyId: string; actorId: string }): Promise<SubjectRequest> {
    const row = this.memory.requests.find((item) => item.scopeKey === scopeKey(scope) && item.request.id === id);
    if (!row || isClosed(row.request)) throw privacyErrors.requestClosed();
    row.request = { ...row.request, status: 'em_andamento', partyId: row.request.partyId ?? input.partyId };
    return this.view(row.request);
  }

  async openLegalHolds(_tx: unknown, scope: SubjectScope, partyId: string): Promise<LegalHold[]> {
    return structuredClone(this.memory.holds.filter((row) => row.scopeKey === scopeKey(scope) && row.hold.partyId === partyId && row.hold.releasedAt === null).map((row) => row.hold));
  }

  async listLegalHolds(scope: SubjectScope, partyId: string): Promise<LegalHold[]> {
    const holds = this.memory.holds.filter((row) => row.scopeKey === scopeKey(scope) && row.hold.partyId === partyId).map((row) => row.hold);
    return structuredClone(holds.sort((a, b) => Number(a.releasedAt !== null) - Number(b.releasedAt !== null) || b.createdAt.localeCompare(a.createdAt)));
  }

  async insertLegalHold(_tx: unknown, scope: SubjectScope, input: { partyId: string; reason: LegalHoldReason; reference: string | null; actorId: string }): Promise<LegalHold> {
    const hold: LegalHold = { id: randomUUID(), partyId: input.partyId, reason: input.reason, reference: input.reference, createdAt: this.tick(), createdBy: input.actorId, releasedAt: null, releasedBy: null };
    this.memory.holds.push({ scopeKey: scopeKey(scope), hold });
    return structuredClone(hold);
  }

  async getLegalHold(_tx: unknown, scope: SubjectScope, id: string): Promise<LegalHold | null> {
    const row = this.memory.holds.find((item) => item.scopeKey === scopeKey(scope) && item.hold.id === id);
    return row ? structuredClone(row.hold) : null;
  }

  async releaseLegalHold(_tx: unknown, scope: SubjectScope, id: string, actorId: string): Promise<LegalHold> {
    const row = this.memory.holds.find((item) => item.scopeKey === scopeKey(scope) && item.hold.id === id && item.hold.releasedAt === null);
    if (!row) throw privacyErrors.legalHoldReleased();
    Object.assign(row.hold, { releasedAt: this.tick(), releasedBy: actorId });
    return structuredClone(row.hold);
  }

  async suspensionOf(_tx: unknown, _scope: SubjectScope, requestId: string): Promise<EraseSuspension | null> {
    return structuredClone(this.memory.suspensions.get(requestId) ?? null);
  }

  async suspendErase(_tx: unknown, _scope: SubjectScope, input: { requestId: string; partyId: string; reasons: LegalHoldReason[]; holdIds: string[] }): Promise<void> {
    const current = this.memory.suspensions.get(input.requestId);
    this.memory.suspensions.set(input.requestId, {
      partyId: input.partyId, reasons: input.reasons, holdIds: input.holdIds, suspendedAt: current && current.resumedAt === null ? current.suspendedAt : this.tick(), resumedAt: null, decidedHolds: current?.decidedHolds ?? [],
    });
  }

  async resumeSuspended(_tx: unknown, _scope: SubjectScope, requestId: string): Promise<void> {
    const current = this.memory.suspensions.get(requestId);
    if (current) this.memory.suspensions.set(requestId, { ...current, resumedAt: this.tick() });
  }

  async decideSuspension(_tx: unknown, _scope: SubjectScope, input: { requestId: string; holdIds: string[] }): Promise<void> {
    const current = this.memory.suspensions.get(input.requestId);
    if (current) this.memory.suspensions.set(input.requestId, { ...current, decidedHolds: [...current.decidedHolds, ...input.holdIds] });
  }

  async suspendedRequests(scope: SubjectScope, partyId?: string): Promise<Array<{ requestId: string; partyId: string }>> {
    return this.memory.requests.filter((row) => row.scopeKey === scopeKey(scope) && !isClosed(row.request)).flatMap(({ request }) => {
      const suspension = this.memory.suspensions.get(request.id);
      return suspension && suspension.resumedAt === null && (partyId === undefined || suspension.partyId === partyId) ? [{ requestId: request.id, partyId: suspension.partyId }] : [];
    });
  }

  /** Relógio que sempre anda: dois processos do mesmo milissegundo não empatam na ordem da lista. */
  private tick(): string {
    this.lastTick = Math.max(Date.now(), this.lastTick + 1);
    return new Date(this.lastTick).toISOString();
  }

  private view(request: SubjectRequest): SubjectRequest {
    const suspension = this.memory.suspensions.get(request.id);
    const holds = this.memory.holds.map((row) => row.hold).filter((hold) => suspension !== undefined && hold.releasedAt === null
      && (hold.partyId === suspension.partyId || suspension.holdIds.includes(hold.id)) && !suspension.decidedHolds.includes(hold.id));
    return structuredClone(suspension && suspension.resumedAt === null && !isClosed(request) && holds.length > 0
      ? { ...request, legalHold: legalHoldView(request.protocol, suspension.suspendedAt, holds) } : request);
  }

  async listRequests(scope: SubjectScope, query: SubjectRequestListQuery, now: Date): Promise<{ items: SubjectRequest[]; total: number }> {
    const limit = query.dueWithinDays === undefined ? undefined : now.getTime() + query.dueWithinDays * 86_400_000;
    const matched = this.memory.requests
      .filter((row) => row.scopeKey === scopeKey(scope))
      .map((row) => row.request)
      .filter((request) => (!query.id || request.id === query.id)
        && (!query.status || request.status === query.status)
        && (!query.type || request.type === query.type)
        && (!query.partyId || request.partyId === query.partyId)
        && (!query.createdBy || request.createdBy === query.createdBy)
        && (query.erasePending === undefined || (request.erasePending === true) === query.erasePending)
        && (limit === undefined || ((request.status === 'aberto' || request.status === 'em_andamento') && Date.parse(request.dueAt) <= limit)))
      .sort((a, b) => Number(isClosed(a)) - Number(isClosed(b)) || a.dueAt.localeCompare(b.dueAt) || a.protocol.localeCompare(b.protocol));
    const start = (query.page - 1) * query.pageSize;
    return { items: matched.slice(start, start + query.pageSize).map((request) => this.view(request)), total: matched.length };
  }

  async getParty(_tx: unknown, scope: SubjectScope, partyId: string): Promise<PrivacyParty | null> {
    const party = await this.options.parties.get(scope, partyId);
    if (!party) return null;
    return { id: party.id, name: party.name, roles: [...party.roles], ownerId: party.ownerId, document: party.document ? { ...party.document } : null, anonymizedAt: this.memory.anonymized.get(party.id) ?? party.anonymizedAt ?? null };
  }

  async loadPersonalData(scope: SubjectScope, partyId: string): Promise<PartyPersonalDataSource | null> {
    const party = await this.options.parties.get(scope, partyId);
    if (!party) return null;
    const receivables = await (this.options.receivables?.(scope, partyId) ?? Promise.resolve([]));
    const sales = await (this.options.sales?.(scope, partyId) ?? Promise.resolve([]));
    return {
      party: exportSubjectOf(party, this.memory.anonymized.get(party.id) ?? null),
      addresses: party.addresses.map((address) => ({
        kind: address.kind, postalCode: address.postalCode ?? null, street: address.street ?? null, number: address.number ?? null,
        complement: address.complement ?? null, district: address.district ?? null, city: address.city ?? null, cityIbge: address.cityIbge ?? null,
        state: address.state ?? null, country: address.country,
      })),
      contacts: party.contacts.map((contact) => ({ name: contact.name, role: contact.role ?? null, email: contact.email ?? null, phone: contact.phone ?? null, isBilling: contact.isBilling })),
      sales: sales.map((sale, index) => ({ id: sale.id, kind: sale.kind, number: index + 1, status: sale.status, issueDate: sale.issueDate, totalCents: 0 })),
      receivables: receivables.map((receivable) => ({ id: receivable.id, description: null, amountCents: null, dueDate: receivable.dueDate, status: receivable.status })),
      contracts: [],
      opportunities: [],
      creditChecks: [],
      importRows: 0,
      privacyRequests: this.memory.requests
        .filter((row) => row.scopeKey === scopeKey(scope) && row.request.partyId === partyId)
        .map((row) => ({ protocol: row.request.protocol, type: row.request.type, status: row.request.status, openedAt: row.request.openedAt })),
      auditEvents: 0,
    };
  }

  async salesOf(_tx: unknown, scope: SubjectScope, partyId: string): Promise<SaleSnapshot[]> {
    return this.options.sales?.(scope, partyId) ?? [];
  }

  async contractsOf(_tx: unknown, scope: SubjectScope, partyId: string): Promise<ContractSnapshot[]> {
    return this.options.contracts?.(scope, partyId) ?? [];
  }

  async financeOf(_tx: unknown, scope: SubjectScope, partyId: string): Promise<FinanceSnapshot> {
    return this.options.finance?.(scope, partyId) ?? { ...EMPTY_FINANCE_SNAPSHOT };
  }

  async fiscalOf(_tx: unknown, scope: SubjectScope, partyId: string): Promise<FiscalSnapshot> {
    return this.options.fiscal?.(scope, partyId) ?? { ...EMPTY_FISCAL_SNAPSHOT, documents: [] };
  }

  async anonymize(_tx: unknown, scope: SubjectScope, apply: AnonymizationApply): Promise<AnonymizationOutcome> {
    if (this.memory.anonymized.has(apply.partyId)) throw privacyErrors.alreadyAnonymized();
    const before = await this.options.parties.get(scope, apply.partyId);
    if (!before) throw privacyErrors.partyNotFound();
    await this.options.parties.update(undefined, scope, apply.partyId, {
      name: apply.anonymizedName, tradeName: null, document: null, stateRegistration: null, stateRegistrationUf: null,
      municipalRegistration: null, foreignTaxId: null, foreignTaxIdAbsenceReason: null, buyerType: null, taxpayerIndicator: 'nao_contribuinte', email: null, phone: null, mobile: null, birthDate: null,
      notes: null, tags: [], addresses: [], contacts: [], creditLimitCents: null, creditStatus: 'sem_consulta', active: false,
    }, apply.actorId);
    const at = apply.at.toISOString();
    this.memory.anonymized.set(apply.partyId, at);
    this.memory.retention.push(...apply.retention.map((record) => structuredClone(record)));
    return {
      party: { id: apply.partyId, name: apply.anonymizedName, anonymizedAt: at, retentionUntil: apply.partyRetentionUntil },
      cleared: { addresses: before.addresses.length, contacts: before.contacts.length, creditChecks: 0, importRows: 0, opportunities: 0, refreshedSearch: 0, legacyRecords: 0, legacyActivityEvents: 0, contracts: 0, lostReasons: 0, stageHistoryReasons: 0, salesDocuments: 0, contractAdjustments: 0, quoteLinks: 0, quoteEmails: 0, quoteDecisionEvents: 0, finance: { ...EMPTY_FINANCE_COUNTS }, fiscal: { ...EMPTY_FISCAL_COUNTS }, pos: { ...EMPTY_POS_COUNTS } },
    };
  }
}

function isClosed(request: SubjectRequest): boolean {
  return request.status === 'concluido' || request.status === 'recusado';
}

function exportSubjectOf(party: Party, anonymizedAt: string | null): PartyPersonalDataSource['party'] {
  return {
    id: party.id,
    kind: party.kind,
    roles: [...party.roles],
    name: party.name,
    tradeName: party.tradeName ?? null,
    document: party.document ? { ...party.document } : null,
    stateRegistration: party.stateRegistration ?? null,
    stateRegistrationUf: party.stateRegistrationUf ?? null,
    municipalRegistration: party.municipalRegistration ?? null,
    foreignTaxId: party.foreignTaxId ?? null,
    foreignTaxIdAbsenceReason: party.foreignTaxIdAbsenceReason ?? null,
    email: party.email ?? null,
    phone: party.phone ?? null,
    mobile: party.mobile ?? null,
    birthDate: party.birthDate ?? null,
    notes: party.notes ?? null,
    tags: [...party.tags],
    active: party.active,
    deleted: false,
    anonymizedAt: anonymizedAt ?? party.anonymizedAt ?? null,
    retentionUntil: party.retentionUntil ?? null,
    createdAt: party.createdAt,
    updatedAt: party.updatedAt,
  };
}

export function inMemoryPrivacySubjectsStore(options: InMemoryPrivacySubjectsOptions): InMemoryPrivacySubjectsStore {
  return new InMemoryPrivacySubjectsStore(options);
}
