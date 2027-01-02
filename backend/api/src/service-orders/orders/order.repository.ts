/**
 * F5-E1: repositório da ordem de serviço. Postgres com `dz23_app` no escopo da empresa (`withTenantScope`, RLS por
 * `dz23.tenant_id`/`dz23.company_id`); toda função recebe a transação de quem chama e NUNCA abre conexão própria
 * (`f5-sem-segunda-conexao.test.ts`). Em memória: `in-memory-order.repository.ts`.
 *
 * Travas (ADR-0007 §2.9): a OS é sempre T1 — `findOrder(..., lock = true)` faz `SELECT … FOR UPDATE` da linha antes de
 * qualquer escrita da OS (itens, checklist, anexos, aceite, eventos). E3/E4 travam a OS por aqui antes do estoque/venda.
 * Leituras com `ORDER BY` total (último critério = `id` ou `seq`).
 */
import { sql } from 'drizzle-orm';

import { numericToQtyMilli, quantityToDecimalString } from '../../../../shared/src/quantity.js';
import { companyTimeZoneSql, readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { assertNotUnderLegalHold } from '../../privacy/subject-requests/legal-hold-guard.js';
import { createPostgresServiceOrderExecution } from '../execution/postgres-execution.js';
import { SERVICE_ORDER_STATUSES } from '../service-order.types.js';

import type { PartyRole } from '../../parties/parties.types.js';
import type { ReachableParty } from '../../parties/party-reach.js';
import type { SQL } from 'drizzle-orm';
import type { BusinessTimeZoneSource } from '../../companies/business-time-zone.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { LegalHoldTarget } from '../../privacy/subject-requests/legal-hold-guard.js';
import type {
  ChecklistItemType,
  ChecklistTemplateItem,
  ServiceOrderAcceptanceKind,
  ServiceOrderAttachmentKind,
  ServiceOrderContext,
  ServiceOrderEventKind,
  ServiceOrderItemKind,
  ServiceOrderListQuery,
  ServiceOrderPhotoMimeType,
  ServiceOrderScope,
  ServiceOrderStatus,
} from '../service-order.types.js';

export interface OrderRow {
  id: string;
  number: string;
  sequenceNumber: number;
  customerPartyId: string;
  technicianMemberId: string | null;
  vendorMemberId: string | null;
  businessUnitId: string | null;
  status: ServiceOrderStatus;
  equipmentDescription: string | null;
  equipmentSerial: string | null;
  reportedIssue: string;
  diagnosis: string | null;
  totalCents: number;
  acceptanceRequired: boolean;
  version: number;
  cancelReason: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

export interface ItemRow {
  id: string;
  orderId: string;
  position: number;
  kind: ServiceOrderItemKind;
  productId: string | null;
  description: string;
  qtyMilli: number;
  unitPriceCents: number;
  discountCents: number;
  totalCents: number;
  locationId: string | null;
}

export interface EventRow {
  orderId: string;
  seq: number;
  kind: ServiceOrderEventKind;
  fromStatus: ServiceOrderStatus | null;
  toStatus: ServiceOrderStatus | null;
  reason: string | null;
  actorId: string;
  occurredAt: string;
}

/** F5-E3 (migração 20261213000850): agendar, apontamento de mão de obra e devolução de peça usam a mesma chave de repetição. */
export type RequestOperation = 'open' | 'transition' | 'cancel' | 'accept' | 'photo' | 'checklist'
  | 'schedule' | 'labor_start' | 'labor_stop' | 'labor_manual' | 'labor_cancel' | 'part_return'
  // F5-E4 (migração 20261213001050): faturar a OS.
  | 'bill';

export interface RequestRow {
  keyHash: string;
  operation: RequestOperation;
  fingerprint: string;
  orderId: string;
  actorId: string;
  createdAt: string;
}

export interface TemplateRow {
  id: string;
  name: string;
  active: boolean;
  items: ChecklistTemplateItem[];
  createdBy: string;
  createdAt: string;
}

export interface AnswerRow {
  orderId: string;
  templateId: string;
  itemKey: string;
  label: string;
  type: ChecklistItemType;
  value: boolean | string;
  answeredBy: string;
  answeredAt: string;
}

export interface AttachmentRow {
  id: string;
  orderId: string;
  kind: ServiceOrderAttachmentKind;
  mimeType: ServiceOrderPhotoMimeType;
  sha256: string;
  sizeBytes: number;
  /** FIX-PEND-88: nulo depois do expurgo ao fim da guarda (5 anos depois do fechamento da OS): o arquivo não existe mais. */
  objectKey: string | null;
  createdBy: string;
  createdAt: string;
  removedAt: string | null;
  removedBy: string | null;
}

export interface AcceptanceRow {
  id: string;
  orderId: string;
  kind: ServiceOrderAcceptanceKind;
  signerName: string;
  signerDocument: string | null;
  signedAt: string;
  contentSha256: string;
  signatureAttachmentId: string | null;
  anonymizedAt: string | null;
  createdBy: string;
}

/**
 * Quem pode ver: `ownerId` = "só os seus" (técnico OU vendedor); `unitIds` = unidades da sessão (`null` = todas, só o
 * dono; com lista, a OS sem unidade OU de uma das unidades; `[]` = só a OS sem unidade).
 */
export interface OrderVisibility {
  ownerId: string | null;
  unitIds: readonly string[] | null;
}

export interface OrderListResult {
  rows: OrderRow[];
  total: number;
  counts: Record<ServiceOrderStatus, number>;
}

/** `businessTimeZone` (FUSO-EMPRESA): o fuso da empresa na transação da OS, sem trava (mão de obra e faturamento). */
export interface ServiceOrderRepository<Tx> extends BusinessTimeZoneSource<Tx> {
  findRequest(tx: Tx, scope: ServiceOrderScope, keyHash: string): Promise<RequestRow | null>;
  /** Grava a chave da requisição; a chave repetida estoura a unicidade (o serviço refaz e cai no replay). */
  insertRequest(tx: Tx, scope: ServiceOrderScope, row: RequestRow): Promise<void>;
  claimNumber(tx: Tx, scope: ServiceOrderScope): Promise<number>;
  findCustomer(tx: Tx, scope: ServiceOrderScope, partyId: string): Promise<ReachableParty | null>;
  businessUnitExists(tx: Tx, scope: ServiceOrderScope, unitId: string): Promise<boolean>;
  missingProducts(tx: Tx, scope: ServiceOrderScope, productIds: readonly string[]): Promise<string[]>;
  /** FIX-F5-O1: os ids (técnico/vendedor) que NÃO são membros ativos da empresa (vínculo da empresa ou dono/administrador do inquilino). */
  missingMembers(tx: Tx, scope: ServiceOrderScope, memberIds: readonly string[]): Promise<string[]>;
  /**
   * FIX-O7 (P-b): os membros ATIVOS da empresa (o mesmo conjunto de `missingMembers`) com o nome — e SÓ o nome (dado pessoal
   * mínimo). Nome não cadastrado → null.
   */
  listMembers(tx: Tx, scope: ServiceOrderScope): Promise<Array<{ id: string; name: string | null }>>;
  /** FIX-O7 (P-b): nome de quem é (ou foi) membro da empresa, por id; quem não é membro (ou não tem nome) fica de fora. */
  memberNames(tx: Tx, scope: ServiceOrderScope, memberIds: readonly string[]): Promise<Map<string, string>>;
  getSettings(tx: Tx, scope: ServiceOrderScope): Promise<{ acceptanceRequired: boolean }>;
  saveSettings(tx: Tx, scope: ServiceOrderScope, settings: { acceptanceRequired: boolean }, actorId: string, at: string): Promise<void>;
  insertOrder(tx: Tx, scope: ServiceOrderScope, row: OrderRow): Promise<void>;
  findOrder(tx: Tx, scope: ServiceOrderScope, id: string, visibility: OrderVisibility, lock: boolean): Promise<OrderRow | null>;
  listOrders(tx: Tx, scope: ServiceOrderScope, query: ServiceOrderListQuery, visibility: OrderVisibility): Promise<OrderListResult>;
  /** Grava a OS se a versão no banco ainda é `expectedVersion`; `false` = outra pessoa mudou. */
  updateOrder(tx: Tx, scope: ServiceOrderScope, row: OrderRow, expectedVersion: number): Promise<boolean>;
  listItems(tx: Tx, scope: ServiceOrderScope, orderIds: readonly string[]): Promise<ItemRow[]>;
  insertItems(tx: Tx, scope: ServiceOrderScope, items: readonly ItemRow[], actorId: string, at: string): Promise<void>;
  updateItems(tx: Tx, scope: ServiceOrderScope, items: readonly ItemRow[], actorId: string, at: string): Promise<void>;
  deleteItems(tx: Tx, scope: ServiceOrderScope, orderId: string, ids: readonly string[]): Promise<void>;
  nextEventSeq(tx: Tx, scope: ServiceOrderScope, orderId: string): Promise<number>;
  insertEvent(tx: Tx, scope: ServiceOrderScope, row: EventRow): Promise<void>;
  listEvents(tx: Tx, scope: ServiceOrderScope, orderId: string): Promise<EventRow[]>;
  insertTemplate(tx: Tx, scope: ServiceOrderScope, row: TemplateRow): Promise<void>;
  listTemplates(tx: Tx, scope: ServiceOrderScope): Promise<TemplateRow[]>;
  /** FIX-O12D (T-O11-05): `lock: true` lê com `FOR UPDATE` — só a edição do modelo usa (duas edições simultâneas não perdem uma à outra). */
  findTemplate(tx: Tx, scope: ServiceOrderScope, id: string, options?: { lock?: boolean }): Promise<TemplateRow | null>;
  /** FIX-O11C: grava nome, itens e ativo do modelo (a linha já vem mesclada pelo serviço). */
  updateTemplate(tx: Tx, scope: ServiceOrderScope, row: TemplateRow, updatedBy: string, updatedAt: string): Promise<void>;
  upsertAnswers(tx: Tx, scope: ServiceOrderScope, rows: readonly AnswerRow[]): Promise<void>;
  listAnswers(tx: Tx, scope: ServiceOrderScope, orderId: string): Promise<AnswerRow[]>;
  insertAttachment(tx: Tx, scope: ServiceOrderScope, row: AttachmentRow): Promise<void>;
  findAttachment(tx: Tx, scope: ServiceOrderScope, orderId: string, id: string): Promise<AttachmentRow | null>;
  findLiveAttachmentBySha(tx: Tx, scope: ServiceOrderScope, orderId: string, kind: ServiceOrderAttachmentKind, sha256: string): Promise<AttachmentRow | null>;
  listLiveAttachments(tx: Tx, scope: ServiceOrderScope, orderId: string, kind: ServiceOrderAttachmentKind): Promise<AttachmentRow[]>;
  markAttachmentRemoved(tx: Tx, scope: ServiceOrderScope, id: string, actorId: string, at: string): Promise<boolean>;
  insertAcceptance(tx: Tx, scope: ServiceOrderScope, row: AcceptanceRow): Promise<void>;
  listAcceptances(tx: Tx, scope: ServiceOrderScope, orderIds: readonly string[]): Promise<AcceptanceRow[]>;
  /** T1 das OS do cliente que têm aceite ainda não anonimizado (ordem por id). */
  lockOrdersWithLiveAcceptance(tx: Tx, scope: ServiceOrderScope, partyId: string): Promise<string[]>;
  anonymizeAcceptances(tx: Tx, scope: ServiceOrderScope, orderIds: readonly string[], signerName: string, at: string): Promise<number>;
}

/**
 * F5-E3: o que a execução (peças no estoque, mão de obra, agenda) faz na transação da OS, com a OS JÁ travada (T1) e a
 * versão nova gravada. A ordem de travas segue a ADR-0007 §2.9: T1 (OS) → T2–T5 (o `post` do razão e a porta de reservas)
 * → escritas que só inserem. Sem `execution` (backend em memória da E1) a OS não mexe no estoque.
 */
export interface ServiceOrderExecutionHooks<Tx> {
  /** Antes de gravar a mudança de estado (recusa sem escrever nada: cronômetro de mão de obra correndo). */
  beforeTransition(tx: Tx, ctx: ServiceOrderContext, row: OrderRow, to: ServiceOrderStatus, repository: ServiceOrderRepository<Tx>): Promise<void>;
  /** Depois da mudança de estado gravada: reserva (execução), consumo (conclusão), liberação/estorno (cancelamento). */
  afterTransition(tx: Tx, ctx: ServiceOrderContext, before: OrderRow, after: OrderRow, repository: ServiceOrderRepository<Tx>): Promise<void>;
  /** Antes de gravar os itens editados (recusa: item de mão de obra gerado pelo apontamento não se edita à mão). */
  beforeItemsChanged(tx: Tx, ctx: ServiceOrderContext, row: OrderRow, current: readonly ItemRow[], next: readonly ItemRow[], repository: ServiceOrderRepository<Tx>): Promise<void>;
  /** Depois dos itens gravados (OS em execução: reserva a peça nova e libera a que saiu ou mudou). */
  afterItemsChanged(tx: Tx, ctx: ServiceOrderContext, row: OrderRow, items: readonly ItemRow[], repository: ServiceOrderRepository<Tx>): Promise<void>;
  /**
   * FIX-O10C (1B-M-01): quanto de cada peça voltou ao estoque por devolução parcial depois da conclusão (item → milésimos).
   * O faturamento cobra a quantidade líquida (consumo − devolução). Leitura na transação de quem chama, sem trava.
   */
  returnedPartQuantities(tx: Tx, ctx: ServiceOrderContext, orderId: string): Promise<Map<string, number>>;
}

export interface ServiceOrderBackend<Tx> {
  readonly repository: ServiceOrderRepository<Tx>;
  transaction<T>(scope: ServiceOrderScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** R-SEG-19: recusa (409) apagar ou soltar o que um processo aberto alcança. Em memória não há processo a conferir. */
  assertNoLegalHold?(tx: Tx, scope: ServiceOrderScope, target: LegalHoldTarget): Promise<void>;
  /** F5-E3: peças, mão de obra e agenda na transação da OS (Postgres: ligado por padrão). */
  readonly execution?: ServiceOrderExecutionHooks<Tx>;
}

export function postgresServiceOrderBackend(database: DatabaseService, options: { execution?: ServiceOrderExecutionHooks<DatabaseTransaction> | null } = {}): ServiceOrderBackend<DatabaseTransaction> {
  // F5-E3: por padrão a OS no Postgres mexe no estoque pelas portas (razão da B2, reservas da B4) e cancela o agendamento
  // da agenda (E2), tudo na transação da OS. `execution: null` desliga (só para teste da E1 sem estoque).
  const execution = options.execution === undefined ? createPostgresServiceOrderExecution() : options.execution;
  return {
    repository: new PostgresServiceOrderRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    assertNoLegalHold: (tx, scope, target) => assertNotUnderLegalHold(tx, scope, target),
    ...(execution ? { execution } : {}),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const iso = (column: string) => sql.raw(`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
const scoped = (alias: string, scope: ServiceOrderScope) => sql`${sql.raw(alias)}.tenant_id = ${scope.tenantId} AND ${sql.raw(alias)}.company_id = ${scope.companyId}`;

/** Lista de UUID (já conferidos) como ARRAY do Postgres; nunca dado sem conferência. */
function uuidArray(values: readonly string[]): SQL {
  if (values.some((value) => !UUID.test(value))) throw new RangeError('SERVICE_ORDER_UUID_INVALID');
  return sql`${`{${values.join(',')}}`}::uuid[]`;
}

function toNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) throw new RangeError('SERVICE_ORDER_INTEGER_OUT_OF_RANGE');
  return parsed;
}

type OrderDbRow = {
  id: string; number: string; sequence_number: string; customer_party_id: string; technician_member_id: string | null; vendor_member_id: string | null;
  business_unit_id: string | null; status: string; equipment_description: string | null; equipment_serial: string | null; reported_issue: string;
  diagnosis: string | null; total_cents: string; acceptance_required: boolean; version: number; cancel_reason: string | null; created_at: string;
  updated_at: string; created_by: string; updated_by: string | null;
};

const ORDER_COLUMNS = sql`o.id::text AS id, o.number, o.sequence_number::text AS sequence_number, o.customer_party_id::text AS customer_party_id,
  o.technician_member_id, o.vendor_member_id, o.business_unit_id::text AS business_unit_id, o.status, o.equipment_description, o.equipment_serial,
  o.reported_issue, o.diagnosis, o.total_cents::text AS total_cents, o.acceptance_required, o.version, o.cancel_reason,
  ${iso('o.created_at')} AS created_at, ${iso('o.updated_at')} AS updated_at, o.created_by, o.updated_by`;

function orderFrom(row: OrderDbRow): OrderRow {
  return {
    id: row.id, number: row.number, sequenceNumber: toNumber(row.sequence_number), customerPartyId: row.customer_party_id,
    technicianMemberId: row.technician_member_id, vendorMemberId: row.vendor_member_id, businessUnitId: row.business_unit_id,
    status: row.status as ServiceOrderStatus, equipmentDescription: row.equipment_description, equipmentSerial: row.equipment_serial,
    reportedIssue: row.reported_issue, diagnosis: row.diagnosis, totalCents: toNumber(row.total_cents), acceptanceRequired: row.acceptance_required,
    version: toNumber(row.version), cancelReason: row.cancel_reason, createdAt: row.created_at, updatedAt: row.updated_at,
    createdBy: row.created_by, updatedBy: row.updated_by,
  };
}

function visibilitySql(visibility: OrderVisibility): SQL {
  const parts: SQL[] = [];
  if (visibility.ownerId !== null) parts.push(sql`(o.technician_member_id = ${visibility.ownerId} OR o.vendor_member_id = ${visibility.ownerId})`);
  // FIX-F5-O1: com recorte de unidade, vê a OS sem unidade OU a da sua unidade; sem nenhuma unidade (`[]`), só a sem unidade.
  if (visibility.unitIds !== null) {
    const ids = visibility.unitIds.filter((value) => UUID.test(value));
    parts.push(ids.length === 0 ? sql`o.business_unit_id IS NULL` : sql`(o.business_unit_id IS NULL OR o.business_unit_id = ANY (${uuidArray(ids)}))`);
  }
  return parts.length === 0 ? sql`true` : sql.join(parts, sql` AND `);
}

type ItemDbRow = {
  id: string; service_order_id: string; position: number; kind: string; product_id: string | null; description: string; qty: string;
  unit_price_cents: string; discount_cents: string; total_cents: string; location_id: string | null;
};

type AttachmentDbRow = {
  id: string; service_order_id: string; kind: string; mime_type: string; sha256: string; size_bytes: string; object_key: string | null; created_by: string;
  created_at: string; removed_at: string | null; removed_by: string | null;
};

const ATTACHMENT_COLUMNS = sql`a.id::text AS id, a.service_order_id::text AS service_order_id, a.kind, a.mime_type, a.sha256, a.size_bytes::text AS size_bytes,
  a.object_key, a.created_by, ${iso('a.created_at')} AS created_at, ${iso('a.removed_at')} AS removed_at, a.removed_by`;

function attachmentFrom(row: AttachmentDbRow): AttachmentRow {
  return {
    id: row.id, orderId: row.service_order_id, kind: row.kind as ServiceOrderAttachmentKind, mimeType: row.mime_type as ServiceOrderPhotoMimeType,
    sha256: row.sha256, sizeBytes: toNumber(row.size_bytes), objectKey: row.object_key, createdBy: row.created_by, createdAt: row.created_at,
    removedAt: row.removed_at, removedBy: row.removed_by,
  };
}

type AnswerDbRow = {
  service_order_id: string; template_id: string; item_key: string; item_label: string; item_type: string; answer_bool: boolean | null;
  answer_text: string | null; answer_number: string | null; answered_by: string; answered_at: string;
};

export class PostgresServiceOrderRepository implements ServiceOrderRepository<DatabaseTransaction> {
  async businessTimeZone(tx: DatabaseTransaction, scope: ServiceOrderScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  private async rows<T>(tx: DatabaseTransaction, query: SQL): Promise<T[]> {
    return (await tx.execute(query)).rows as T[];
  }

  private async run(tx: DatabaseTransaction, query: SQL): Promise<number> {
    return (await tx.execute(query)).rowCount ?? 0;
  }

  async findRequest(tx: DatabaseTransaction, scope: ServiceOrderScope, keyHash: string): Promise<RequestRow | null> {
    const [row] = await this.rows<{ key_hash: string; operation: string; fingerprint: string; service_order_id: string; actor_id: string; created_at: string }>(tx, sql`
      SELECT r.key_hash, r.operation, r.fingerprint, r.service_order_id::text AS service_order_id, r.actor_id, ${iso('r.created_at')} AS created_at
        FROM public.service_order_requests AS r WHERE ${scoped('r', scope)} AND r.key_hash = ${keyHash}`);
    return row ? {
      keyHash: row.key_hash, operation: row.operation as RequestOperation, fingerprint: row.fingerprint, orderId: row.service_order_id,
      actorId: row.actor_id, createdAt: row.created_at,
    } : null;
  }

  async insertRequest(tx: DatabaseTransaction, scope: ServiceOrderScope, row: RequestRow): Promise<void> {
    await this.run(tx, sql`
      INSERT INTO public.service_order_requests (tenant_id, company_id, key_hash, operation, fingerprint, service_order_id, actor_id, created_at)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${row.keyHash}, ${row.operation}, ${row.fingerprint}, ${row.orderId}::uuid, ${row.actorId}, ${row.createdAt}::timestamptz)`);
  }

  async claimNumber(tx: DatabaseTransaction, scope: ServiceOrderScope): Promise<number> {
    const [row] = await this.rows<{ issued: string }>(tx, sql`
      INSERT INTO public.service_order_sequences AS seq (tenant_id, company_id, kind, next_value)
      VALUES (${scope.tenantId}, ${scope.companyId}, 'ordem_servico', 2)
      ON CONFLICT (tenant_id, company_id, kind)
      DO UPDATE SET next_value = seq.next_value + 1, updated_at = pg_catalog.now()
      RETURNING (seq.next_value - 1)::text AS issued`);
    const issued = toNumber(row?.issued);
    if (issued < 1) throw new RangeError('SERVICE_ORDER_SEQUENCE_OUT_OF_RANGE');
    return issued;
  }

  async findCustomer(tx: DatabaseTransaction, scope: ServiceOrderScope, partyId: string): Promise<ReachableParty | null> {
    if (!UUID.test(partyId)) return null;
    const [party] = await this.rows<{ id: string; ownerId: string; roles: PartyRole[] }>(tx, sql`
      SELECT p.id::text AS id, p.owner_id AS "ownerId", p.roles FROM public.parties AS p WHERE ${scoped('p', scope)} AND p.id = ${partyId}::uuid AND p.deleted_at IS NULL`);
    return party ?? null;
  }

  async businessUnitExists(tx: DatabaseTransaction, scope: ServiceOrderScope, unitId: string): Promise<boolean> {
    if (!UUID.test(unitId)) return false;
    const rows = await this.rows<{ id: string }>(tx, sql`
      SELECT b.id::text AS id FROM public.business_units AS b WHERE ${scoped('b', scope)} AND b.id = ${unitId}::uuid`);
    return rows.length === 1;
  }

  async missingProducts(tx: DatabaseTransaction, scope: ServiceOrderScope, productIds: readonly string[]): Promise<string[]> {
    const ids = [...new Set(productIds)];
    if (ids.length === 0) return [];
    const valid = ids.filter((id) => UUID.test(id));
    const found = valid.length === 0 ? [] : await this.rows<{ id: string }>(tx, sql`
      SELECT c.id::text AS id FROM public.catalog_items AS c WHERE ${scoped('c', scope)} AND c.id = ANY (${uuidArray(valid)})`);
    const present = new Set(found.map((row) => row.id));
    return ids.filter((id) => !present.has(id));
  }

  async missingMembers(tx: DatabaseTransaction, scope: ServiceOrderScope, memberIds: readonly string[]): Promise<string[]> {
    const ids = [...new Set(memberIds)];
    if (ids.length === 0) return [];
    const list = sql.join(ids.map((id) => sql`${id}`), sql`, `);
    const found = await this.rows<{ user_id: string }>(tx, sql`
      SELECT cm.user_id FROM public.company_memberships AS cm
       WHERE cm.tenant_id = ${scope.tenantId} AND cm.company_id = ${scope.companyId} AND cm.status = 'active' AND cm.user_id IN (${list})
      UNION
      SELECT tm.user_id FROM public.tenant_memberships AS tm
       WHERE tm.tenant_id = ${scope.tenantId} AND tm.status = 'active' AND tm.role IN ('tenant_owner', 'tenant_admin') AND tm.user_id IN (${list})
      ORDER BY 1`);
    const present = new Set(found.map((row) => row.user_id));
    return ids.filter((id) => !present.has(id));
  }

  // FIX-O7 (P-b): o nome vem de `lookup_user_by_id` (SECURITY DEFINER da linha de base, EXECUTE para dz23_app; o dz23_app não lê
  // a tabela de pessoas): só a coluna `name` sai daqui — nunca e-mail, telefone ou documento.
  async listMembers(tx: DatabaseTransaction, scope: ServiceOrderScope): Promise<Array<{ id: string; name: string | null }>> {
    const rows = await this.rows<{ id: string; name: string | null }>(tx, sql`
      SELECT m.user_id AS id, NULLIF(pg_catalog.btrim(u.name), '') AS name
        FROM (SELECT cm.user_id::text AS user_id FROM public.company_memberships AS cm
               WHERE cm.tenant_id = ${scope.tenantId} AND cm.company_id = ${scope.companyId} AND cm.status = 'active'
              UNION
              SELECT tm.user_id::text AS user_id FROM public.tenant_memberships AS tm
               WHERE tm.tenant_id = ${scope.tenantId} AND tm.status = 'active' AND tm.role IN ('tenant_owner', 'tenant_admin')) AS m
        CROSS JOIN LATERAL public.lookup_user_by_id(m.user_id) AS u
       WHERE u.status = 'active'
       ORDER BY name NULLS LAST, id`);
    return rows.map((row) => ({ id: String(row.id), name: row.name === null ? null : String(row.name) }));
  }

  async memberNames(tx: DatabaseTransaction, scope: ServiceOrderScope, memberIds: readonly string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const ids = [...new Set(memberIds.filter((id) => typeof id === 'string' && id !== ''))];
    if (ids.length === 0) return map;
    const list = sql.join(ids.map((id) => sql`${id}`), sql`, `);
    const rows = await this.rows<{ id: string; name: string | null }>(tx, sql`
      SELECT m.id, NULLIF(pg_catalog.btrim(u.name), '') AS name
        FROM (SELECT DISTINCT v.id FROM (VALUES ${sql.join(ids.map((id) => sql`(${id}::text)`), sql`, `)}) AS v(id)) AS m
        CROSS JOIN LATERAL public.lookup_user_by_id(m.id) AS u
       WHERE m.id IN (SELECT cm.user_id::text FROM public.company_memberships AS cm
                       WHERE cm.tenant_id = ${scope.tenantId} AND cm.company_id = ${scope.companyId} AND cm.user_id::text IN (${list})
                      UNION
                      SELECT tm.user_id::text FROM public.tenant_memberships AS tm
                       WHERE tm.tenant_id = ${scope.tenantId} AND tm.role IN ('tenant_owner', 'tenant_admin') AND tm.user_id::text IN (${list}))
       ORDER BY m.id`);
    for (const row of rows) if (typeof row.name === 'string') map.set(String(row.id), row.name);
    return map;
  }

  async getSettings(tx: DatabaseTransaction, scope: ServiceOrderScope): Promise<{ acceptanceRequired: boolean }> {
    const [row] = await this.rows<{ acceptance_required: boolean }>(tx, sql`
      SELECT s.acceptance_required FROM public.service_order_settings AS s WHERE ${scoped('s', scope)}`);
    return { acceptanceRequired: row ? row.acceptance_required : true };
  }

  async saveSettings(tx: DatabaseTransaction, scope: ServiceOrderScope, settings: { acceptanceRequired: boolean }, actorId: string, at: string): Promise<void> {
    await this.run(tx, sql`
      INSERT INTO public.service_order_settings (tenant_id, company_id, acceptance_required, created_by, updated_by, created_at, updated_at)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${settings.acceptanceRequired}, ${actorId}, ${actorId}, ${at}::timestamptz, ${at}::timestamptz)
      ON CONFLICT (tenant_id, company_id)
      DO UPDATE SET acceptance_required = EXCLUDED.acceptance_required, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`);
  }

  async insertOrder(tx: DatabaseTransaction, scope: ServiceOrderScope, row: OrderRow): Promise<void> {
    await this.run(tx, sql`
      INSERT INTO public.service_orders (id, tenant_id, company_id, number, sequence_number, customer_party_id, technician_member_id, vendor_member_id,
        business_unit_id, status, equipment_description, equipment_serial, reported_issue, diagnosis, total_cents, acceptance_required, version,
        cancel_reason, created_at, updated_at, created_by, updated_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.number}, ${row.sequenceNumber}, ${row.customerPartyId}::uuid,
        ${row.technicianMemberId}, ${row.vendorMemberId}, ${row.businessUnitId}::uuid, ${row.status}, ${row.equipmentDescription}, ${row.equipmentSerial},
        ${row.reportedIssue}, ${row.diagnosis}, ${row.totalCents}, ${row.acceptanceRequired}, ${row.version}, ${row.cancelReason},
        ${row.createdAt}::timestamptz, ${row.updatedAt}::timestamptz, ${row.createdBy}, ${row.updatedBy})`);
  }

  async findOrder(tx: DatabaseTransaction, scope: ServiceOrderScope, id: string, visibility: OrderVisibility, lock: boolean): Promise<OrderRow | null> {
    if (!UUID.test(id)) return null;
    const [row] = await this.rows<OrderDbRow>(tx, sql`
      SELECT ${ORDER_COLUMNS} FROM public.service_orders AS o
       WHERE ${scoped('o', scope)} AND o.id = ${id}::uuid AND ${visibilitySql(visibility)}
       ${lock ? sql`FOR UPDATE OF o` : sql``}`);
    return row ? orderFrom(row) : null;
  }

  async listOrders(tx: DatabaseTransaction, scope: ServiceOrderScope, query: ServiceOrderListQuery, visibility: OrderVisibility): Promise<OrderListResult> {
    const filters: SQL[] = [scoped('o', scope), visibilitySql(visibility)];
    if (query.technicianMemberId) filters.push(sql`o.technician_member_id = ${query.technicianMemberId}`);
    if (query.customerPartyId && UUID.test(query.customerPartyId)) filters.push(sql`o.customer_party_id = ${query.customerPartyId}::uuid`);
    if (query.customerPartyId && !UUID.test(query.customerPartyId)) filters.push(sql`false`);
    // FIX-F5-O1 (ADR-0002): o período é o dia de negócio da empresa (fuso dela), não o dia UTC.
    if (query.from) filters.push(sql`o.created_at >= (${query.from}::date)::timestamp AT TIME ZONE ${companyTimeZoneSql(scope)}`);
    if (query.to) filters.push(sql`o.created_at < ((${query.to}::date + 1)::timestamp AT TIME ZONE ${companyTimeZoneSql(scope)})`);
    const base = sql.join(filters, sql` AND `);
    const statusFilter = query.status && query.status.length > 0
      ? sql`o.status = ANY (${`{${query.status.filter((status) => (SERVICE_ORDER_STATUSES as readonly string[]).includes(status)).join(',')}}`}::text[])`
      : sql`true`;
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    const rows = await this.rows<OrderDbRow>(tx, sql`
      SELECT ${ORDER_COLUMNS} FROM public.service_orders AS o
       WHERE ${base} AND ${statusFilter}
       ORDER BY o.created_at DESC, o.id DESC
       LIMIT ${limit} OFFSET ${offset}`);
    const [total] = await this.rows<{ n: string }>(tx, sql`SELECT count(*)::text AS n FROM public.service_orders AS o WHERE ${base} AND ${statusFilter}`);
    const grouped = await this.rows<{ status: string; n: string }>(tx, sql`
      SELECT o.status, count(*)::text AS n FROM public.service_orders AS o WHERE ${base} GROUP BY o.status ORDER BY o.status`);
    const counts = Object.fromEntries(SERVICE_ORDER_STATUSES.map((status) => [status, 0])) as Record<ServiceOrderStatus, number>;
    for (const row of grouped) counts[row.status as ServiceOrderStatus] = toNumber(row.n);
    return { rows: rows.map(orderFrom), total: toNumber(total?.n ?? 0), counts };
  }

  async updateOrder(tx: DatabaseTransaction, scope: ServiceOrderScope, row: OrderRow, expectedVersion: number): Promise<boolean> {
    const count = await this.run(tx, sql`
      UPDATE public.service_orders AS o
         SET customer_party_id = ${row.customerPartyId}::uuid, technician_member_id = ${row.technicianMemberId}, vendor_member_id = ${row.vendorMemberId},
             business_unit_id = ${row.businessUnitId}::uuid, status = ${row.status}, equipment_description = ${row.equipmentDescription},
             equipment_serial = ${row.equipmentSerial}, reported_issue = ${row.reportedIssue}, diagnosis = ${row.diagnosis}, total_cents = ${row.totalCents},
             version = ${row.version}, cancel_reason = ${row.cancelReason}, updated_at = ${row.updatedAt}::timestamptz, updated_by = ${row.updatedBy}
       WHERE ${scoped('o', scope)} AND o.id = ${row.id}::uuid AND o.version = ${expectedVersion}`);
    return count === 1;
  }

  async listItems(tx: DatabaseTransaction, scope: ServiceOrderScope, orderIds: readonly string[]): Promise<ItemRow[]> {
    const ids = orderIds.filter((id) => UUID.test(id));
    if (ids.length === 0) return [];
    const rows = await this.rows<ItemDbRow>(tx, sql`
      SELECT i.id::text AS id, i.service_order_id::text AS service_order_id, i.position, i.kind, i.product_id::text AS product_id, i.description,
             i.qty::text AS qty, i.unit_price_cents::text AS unit_price_cents, i.discount_cents::text AS discount_cents, i.total_cents::text AS total_cents,
             i.location_id::text AS location_id
        FROM public.service_order_items AS i
       WHERE ${scoped('i', scope)} AND i.service_order_id = ANY (${uuidArray(ids)})
       ORDER BY i.service_order_id, i.position, i.id`);
    return rows.map((row) => ({
      id: row.id, orderId: row.service_order_id, position: toNumber(row.position), kind: row.kind as ServiceOrderItemKind, productId: row.product_id,
      description: row.description, qtyMilli: numericToQtyMilli(row.qty), unitPriceCents: toNumber(row.unit_price_cents),
      discountCents: toNumber(row.discount_cents), totalCents: toNumber(row.total_cents), locationId: row.location_id,
    }));
  }

  async insertItems(tx: DatabaseTransaction, scope: ServiceOrderScope, items: readonly ItemRow[], actorId: string, at: string): Promise<void> {
    for (const item of items) {
      await this.run(tx, sql`
        INSERT INTO public.service_order_items (id, tenant_id, company_id, service_order_id, position, kind, product_id, description, qty,
          unit_price_cents, discount_cents, total_cents, location_id, created_at, updated_at, created_by, updated_by)
        VALUES (${item.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${item.orderId}::uuid, ${item.position}, ${item.kind}, ${item.productId}::uuid,
          ${item.description}, ${quantityToDecimalString(item.qtyMilli)}::numeric, ${item.unitPriceCents}, ${item.discountCents}, ${item.totalCents},
          ${item.locationId}::uuid, ${at}::timestamptz, ${at}::timestamptz, ${actorId}, ${actorId})`);
    }
  }

  async updateItems(tx: DatabaseTransaction, scope: ServiceOrderScope, items: readonly ItemRow[], actorId: string, at: string): Promise<void> {
    for (const item of items) {
      await this.run(tx, sql`
        UPDATE public.service_order_items AS i
           SET position = ${item.position}, kind = ${item.kind}, product_id = ${item.productId}::uuid, description = ${item.description},
               qty = ${quantityToDecimalString(item.qtyMilli)}::numeric, unit_price_cents = ${item.unitPriceCents}, discount_cents = ${item.discountCents},
               total_cents = ${item.totalCents}, location_id = ${item.locationId}::uuid, updated_at = ${at}::timestamptz, updated_by = ${actorId}
         WHERE ${scoped('i', scope)} AND i.id = ${item.id}::uuid AND i.service_order_id = ${item.orderId}::uuid`);
    }
  }

  async deleteItems(tx: DatabaseTransaction, scope: ServiceOrderScope, orderId: string, ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.run(tx, sql`
      DELETE FROM public.service_order_items AS i WHERE ${scoped('i', scope)} AND i.service_order_id = ${orderId}::uuid AND i.id = ANY (${uuidArray(ids)})`);
  }

  async nextEventSeq(tx: DatabaseTransaction, scope: ServiceOrderScope, orderId: string): Promise<number> {
    const [row] = await this.rows<{ next: string }>(tx, sql`
      SELECT (coalesce(max(e.seq), 0) + 1)::text AS next FROM public.service_order_events AS e WHERE ${scoped('e', scope)} AND e.service_order_id = ${orderId}::uuid`);
    return toNumber(row?.next ?? 1);
  }

  async insertEvent(tx: DatabaseTransaction, scope: ServiceOrderScope, row: EventRow): Promise<void> {
    await this.run(tx, sql`
      INSERT INTO public.service_order_events (tenant_id, company_id, service_order_id, seq, kind, from_status, to_status, reason, actor_id, occurred_at)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${row.orderId}::uuid, ${row.seq}, ${row.kind}, ${row.fromStatus}, ${row.toStatus}, ${row.reason},
        ${row.actorId}, ${row.occurredAt}::timestamptz)`);
  }

  async listEvents(tx: DatabaseTransaction, scope: ServiceOrderScope, orderId: string): Promise<EventRow[]> {
    const rows = await this.rows<{ seq: number; kind: string; from_status: string | null; to_status: string | null; reason: string | null; actor_id: string; occurred_at: string }>(tx, sql`
      SELECT e.seq, e.kind, e.from_status, e.to_status, e.reason, e.actor_id, ${iso('e.occurred_at')} AS occurred_at
        FROM public.service_order_events AS e WHERE ${scoped('e', scope)} AND e.service_order_id = ${orderId}::uuid
       ORDER BY e.seq, e.id`);
    return rows.map((row) => ({
      orderId, seq: toNumber(row.seq), kind: row.kind as ServiceOrderEventKind, fromStatus: row.from_status as ServiceOrderStatus | null,
      toStatus: row.to_status as ServiceOrderStatus | null, reason: row.reason, actorId: row.actor_id, occurredAt: row.occurred_at,
    }));
  }

  async insertTemplate(tx: DatabaseTransaction, scope: ServiceOrderScope, row: TemplateRow): Promise<void> {
    await this.run(tx, sql`
      INSERT INTO public.service_order_checklist_templates (id, tenant_id, company_id, name, items, active, created_at, updated_at, created_by, updated_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.name}, ${JSON.stringify(row.items)}::jsonb, ${row.active},
        ${row.createdAt}::timestamptz, ${row.createdAt}::timestamptz, ${row.createdBy}, ${row.createdBy})`);
  }

  private templateFrom(row: { id: string; name: string; active: boolean; items: unknown; created_by: string; created_at: string }): TemplateRow {
    const stored = (typeof row.items === 'string' ? JSON.parse(row.items) : row.items) as Array<Omit<ChecklistTemplateItem, 'required'> & { required?: boolean }>;
    // Modelos de antes de FIX-O11C não têm `required`: valem como não obrigatórios.
    const items = stored.map((item): ChecklistTemplateItem => ({ key: item.key, label: item.label, type: item.type, required: item.required === true }));
    return { id: row.id, name: row.name, active: row.active, items, createdBy: row.created_by, createdAt: row.created_at };
  }

  async updateTemplate(tx: DatabaseTransaction, scope: ServiceOrderScope, row: TemplateRow, updatedBy: string, updatedAt: string): Promise<void> {
    await this.run(tx, sql`
      UPDATE public.service_order_checklist_templates AS t
         SET name = ${row.name}, items = ${JSON.stringify(row.items)}::jsonb, active = ${row.active}, updated_at = ${updatedAt}::timestamptz, updated_by = ${updatedBy}
       WHERE ${scoped('t', scope)} AND t.id = ${row.id}::uuid`);
  }

  async listTemplates(tx: DatabaseTransaction, scope: ServiceOrderScope): Promise<TemplateRow[]> {
    const rows = await this.rows<{ id: string; name: string; active: boolean; items: unknown; created_by: string; created_at: string }>(tx, sql`
      SELECT t.id::text AS id, t.name, t.active, t.items, t.created_by, ${iso('t.created_at')} AS created_at
        FROM public.service_order_checklist_templates AS t WHERE ${scoped('t', scope)} ORDER BY t.name, t.id`);
    return rows.map((row) => this.templateFrom(row));
  }

  async findTemplate(tx: DatabaseTransaction, scope: ServiceOrderScope, id: string, options: { lock?: boolean } = {}): Promise<TemplateRow | null> {
    if (!UUID.test(id)) return null;
    const lock = options.lock === true ? sql` FOR UPDATE OF t` : sql``;
    const [row] = await this.rows<{ id: string; name: string; active: boolean; items: unknown; created_by: string; created_at: string }>(tx, sql`
      SELECT t.id::text AS id, t.name, t.active, t.items, t.created_by, ${iso('t.created_at')} AS created_at
        FROM public.service_order_checklist_templates AS t WHERE ${scoped('t', scope)} AND t.id = ${id}::uuid${lock}`);
    return row ? this.templateFrom(row) : null;
  }

  async upsertAnswers(tx: DatabaseTransaction, scope: ServiceOrderScope, rows: readonly AnswerRow[]): Promise<void> {
    for (const row of rows) {
      const bool = row.type === 'sim_nao' ? row.value === true : null;
      const text = row.type === 'texto' ? String(row.value) : null;
      const number = row.type === 'numero' ? String(row.value) : null;
      await this.run(tx, sql`
        INSERT INTO public.service_order_checklist_answers (tenant_id, company_id, service_order_id, template_id, item_key, item_label, item_type,
          answer_bool, answer_text, answer_number, answered_by, answered_at)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${row.orderId}::uuid, ${row.templateId}::uuid, ${row.itemKey}, ${row.label}, ${row.type},
          ${bool}, ${text}, ${number}::numeric, ${row.answeredBy}, ${row.answeredAt}::timestamptz)
        ON CONFLICT (tenant_id, company_id, service_order_id, template_id, item_key)
        DO UPDATE SET item_label = EXCLUDED.item_label, item_type = EXCLUDED.item_type, answer_bool = EXCLUDED.answer_bool, answer_text = EXCLUDED.answer_text,
          answer_number = EXCLUDED.answer_number, answered_by = EXCLUDED.answered_by, answered_at = EXCLUDED.answered_at`);
    }
  }

  async listAnswers(tx: DatabaseTransaction, scope: ServiceOrderScope, orderId: string): Promise<AnswerRow[]> {
    const rows = await this.rows<AnswerDbRow>(tx, sql`
      SELECT c.service_order_id::text AS service_order_id, c.template_id::text AS template_id, c.item_key, c.item_label, c.item_type, c.answer_bool,
             c.answer_text, c.answer_number::text AS answer_number, c.answered_by, ${iso('c.answered_at')} AS answered_at
        FROM public.service_order_checklist_answers AS c WHERE ${scoped('c', scope)} AND c.service_order_id = ${orderId}::uuid
       ORDER BY c.template_id, c.item_key, c.id`);
    return rows.map((row) => ({
      orderId: row.service_order_id, templateId: row.template_id, itemKey: row.item_key, label: row.item_label, type: row.item_type as ChecklistItemType,
      value: row.item_type === 'sim_nao' ? row.answer_bool === true : row.item_type === 'texto' ? (row.answer_text ?? '') : normalizeDecimal(row.answer_number ?? '0'),
      answeredBy: row.answered_by, answeredAt: row.answered_at,
    }));
  }

  async insertAttachment(tx: DatabaseTransaction, scope: ServiceOrderScope, row: AttachmentRow): Promise<void> {
    await this.run(tx, sql`
      INSERT INTO public.service_order_attachments (id, tenant_id, company_id, service_order_id, kind, mime_type, sha256, size_bytes, object_key, created_by, created_at)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.orderId}::uuid, ${row.kind}, ${row.mimeType}, ${row.sha256}, ${row.sizeBytes},
        ${row.objectKey}, ${row.createdBy}, ${row.createdAt}::timestamptz)`);
  }

  async findAttachment(tx: DatabaseTransaction, scope: ServiceOrderScope, orderId: string, id: string): Promise<AttachmentRow | null> {
    if (!UUID.test(id)) return null;
    const [row] = await this.rows<AttachmentDbRow>(tx, sql`
      SELECT ${ATTACHMENT_COLUMNS} FROM public.service_order_attachments AS a
       WHERE ${scoped('a', scope)} AND a.service_order_id = ${orderId}::uuid AND a.id = ${id}::uuid`);
    return row ? attachmentFrom(row) : null;
  }

  async findLiveAttachmentBySha(tx: DatabaseTransaction, scope: ServiceOrderScope, orderId: string, kind: ServiceOrderAttachmentKind, sha256: string): Promise<AttachmentRow | null> {
    const [row] = await this.rows<AttachmentDbRow>(tx, sql`
      SELECT ${ATTACHMENT_COLUMNS} FROM public.service_order_attachments AS a
       WHERE ${scoped('a', scope)} AND a.service_order_id = ${orderId}::uuid AND a.kind = ${kind} AND a.sha256 = ${sha256} AND a.removed_at IS NULL
       ORDER BY a.created_at, a.id LIMIT 1`);
    return row ? attachmentFrom(row) : null;
  }

  async listLiveAttachments(tx: DatabaseTransaction, scope: ServiceOrderScope, orderId: string, kind: ServiceOrderAttachmentKind): Promise<AttachmentRow[]> {
    const rows = await this.rows<AttachmentDbRow>(tx, sql`
      SELECT ${ATTACHMENT_COLUMNS} FROM public.service_order_attachments AS a
       WHERE ${scoped('a', scope)} AND a.service_order_id = ${orderId}::uuid AND a.kind = ${kind} AND a.removed_at IS NULL
       ORDER BY a.created_at, a.id`);
    return rows.map(attachmentFrom);
  }

  async markAttachmentRemoved(tx: DatabaseTransaction, scope: ServiceOrderScope, id: string, actorId: string, at: string): Promise<boolean> {
    const count = await this.run(tx, sql`
      UPDATE public.service_order_attachments AS a SET removed_at = ${at}::timestamptz, removed_by = ${actorId}
       WHERE ${scoped('a', scope)} AND a.id = ${id}::uuid AND a.removed_at IS NULL`);
    return count === 1;
  }

  async insertAcceptance(tx: DatabaseTransaction, scope: ServiceOrderScope, row: AcceptanceRow): Promise<void> {
    await this.run(tx, sql`
      INSERT INTO public.service_order_acceptances (id, tenant_id, company_id, service_order_id, kind, signer_name, signer_document, signed_at, content_sha256,
        signature_attachment_id, created_by, created_at)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.orderId}::uuid, ${row.kind}, ${row.signerName}, ${row.signerDocument},
        ${row.signedAt}::timestamptz, ${row.contentSha256}, ${row.signatureAttachmentId}::uuid, ${row.createdBy}, ${row.signedAt}::timestamptz)`);
  }

  async listAcceptances(tx: DatabaseTransaction, scope: ServiceOrderScope, orderIds: readonly string[]): Promise<AcceptanceRow[]> {
    const ids = orderIds.filter((id) => UUID.test(id));
    if (ids.length === 0) return [];
    const rows = await this.rows<{
      id: string; service_order_id: string; kind: string; signer_name: string; signer_document: string | null; signed_at: string; content_sha256: string;
      signature_attachment_id: string | null; anonymized_at: string | null; created_by: string;
    }>(tx, sql`
      SELECT c.id::text AS id, c.service_order_id::text AS service_order_id, c.kind, c.signer_name, c.signer_document, ${iso('c.signed_at')} AS signed_at,
             c.content_sha256, c.signature_attachment_id::text AS signature_attachment_id, ${iso('c.anonymized_at')} AS anonymized_at, c.created_by
        FROM public.service_order_acceptances AS c WHERE ${scoped('c', scope)} AND c.service_order_id = ANY (${uuidArray(ids)})
       ORDER BY c.service_order_id, c.id`);
    return rows.map((row) => ({
      id: row.id, orderId: row.service_order_id, kind: row.kind as ServiceOrderAcceptanceKind, signerName: row.signer_name, signerDocument: row.signer_document,
      signedAt: row.signed_at, contentSha256: row.content_sha256, signatureAttachmentId: row.signature_attachment_id, anonymizedAt: row.anonymized_at,
      createdBy: row.created_by,
    }));
  }

  async lockOrdersWithLiveAcceptance(tx: DatabaseTransaction, scope: ServiceOrderScope, partyId: string): Promise<string[]> {
    if (!UUID.test(partyId)) return [];
    const rows = await this.rows<{ id: string }>(tx, sql`
      SELECT o.id::text AS id FROM public.service_orders AS o
       WHERE ${scoped('o', scope)} AND o.customer_party_id = ${partyId}::uuid
         AND EXISTS (SELECT 1 FROM public.service_order_acceptances AS c
                      WHERE c.tenant_id = o.tenant_id AND c.company_id = o.company_id AND c.service_order_id = o.id AND c.anonymized_at IS NULL)
       ORDER BY o.id
       FOR UPDATE OF o`);
    return rows.map((row) => row.id);
  }

  async anonymizeAcceptances(tx: DatabaseTransaction, scope: ServiceOrderScope, orderIds: readonly string[], signerName: string, at: string): Promise<number> {
    if (orderIds.length === 0) return 0;
    return this.run(tx, sql`
      UPDATE public.service_order_acceptances AS c SET signer_name = ${signerName}, signer_document = NULL, anonymized_at = ${at}::timestamptz
       WHERE ${scoped('c', scope)} AND c.service_order_id = ANY (${uuidArray(orderIds)}) AND c.anonymized_at IS NULL`);
  }
}

/** "127.5000" → "127.5"; "12.0000" → "12" (o número do checklist volta como foi digitado, sem zeros à direita). */
export function normalizeDecimal(text: string): string {
  if (!text.includes('.')) return text;
  const trimmed = text.replace(/0+$/u, '').replace(/\.$/u, '');
  return trimmed === '' || trimmed === '-' ? '0' : trimmed;
}
