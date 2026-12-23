import { sql } from 'drizzle-orm';

import { overdueCutoff } from '../../finance/ledger/ledger.types.js';
import { channelPhone, inboxConversationLinks } from './inbox-customer-link.js';

import type { SQL } from 'drizzle-orm';
import type { BusinessDate } from '../../../../shared/src/report-period.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';

/*
 * F6-I2 (REQ-F6-039; ADR-0009 §2.10, §2.11): leituras da saúde do cliente, TODAS na transação do motor (`ctx.tx`, READ ONLY
 * REPEATABLE READ com tempo-limite; nenhuma segunda conexão, nenhuma escrita). Só fatos (contagens, situações e datas); a
 * conta fica no serviço. São as mesmas fontes que a tela somava no navegador:
 *   - clientes: pessoas com o papel cliente; negócios: oportunidades do funil ligadas à pessoa;
 *   - financeiro: parcelas a receber da pessoa, com o corte de vencida da lista de títulos (`overdueCutoff`);
 *   - conversas: a caixa de entrada (`inbox_conversations`, ligada ao cadastro em `inbox-customer-link.ts`) e as antigas dos
 *     registros de trabalho; a antiga que espelha uma da caixa (mesmo cliente e telefone) não conta de novo (FIX-REV-B M4);
 *   - tarefas: registros de trabalho ligados ao cadastro (`clientId`, senão `contactId`).
 * Demonstração e apagados não entram (a regra do Início e do resumo operacional).
 */

export interface HealthReadScope {
  tenantId: string;
  companyId: string;
  /** "Hoje" da empresa (corte de parcela vencida). */
  today: BusinessDate;
}

/** `hasPhone: false` = nenhum telefone no cadastro: conversa dele na caixa não tem como ser reconhecida. */
export interface HealthCustomer { id: string; name: string; createdAtMs: number | null; hasPhone?: boolean }
export interface HealthDeals { customerId: string; dealCount: number; won: boolean }
export interface HealthReceivables { customerId: string; titleCount: number; overdueCount: number; paidCount: number }

/** Campos do registro que a regra de acesso usa (dono, conta e centro de custo). */
interface HealthRecordAccess { ownerId?: unknown; bankAccountId?: unknown; costCenterId?: unknown }
export interface HealthConversationRecord extends HealthRecordAccess {
  id: string;
  /** `null` = conversa da caixa sem ligação certa com um cliente. */
  customerId: string | null;
  /** Com `customerId: null`: os cadastros que podem ser o da conversa (vazio = nenhum telefone parecido). */
  candidateIds?: string[];
  status: unknown;
  updatedAtMs: number;
  /** Prazo de resposta cru; sem prazo gravado → `undefined`. */
  slaDueAt: unknown;
}
export interface HealthTaskRecord extends HealthRecordAccess { id: string; customerId: string; status: unknown; dueAt: unknown }

export interface CustomerHealthReader {
  /** `ownerId` = "só os seus" (null = todos). */
  customers(tx: DatabaseTransaction, scope: HealthReadScope, ownerId: string | null): Promise<HealthCustomer[]>;
  deals(tx: DatabaseTransaction, scope: HealthReadScope, ownerId: string | null): Promise<HealthDeals[]>;
  /** Só é chamado para quem vê contas a receber sem restrição. */
  receivables(tx: DatabaseTransaction, scope: HealthReadScope): Promise<HealthReceivables[]>;
  /** O filtro de acesso por registro é do serviço. */
  conversations(tx: DatabaseTransaction, scope: HealthReadScope): Promise<HealthConversationRecord[]>;
  tasks(tx: DatabaseTransaction, scope: HealthReadScope): Promise<HealthTaskRecord[]>;
  /** Dados da configuração da empresa (`health-score-settings`, uma por empresa) ou `null`. */
  settings(tx: DatabaseTransaction, scope: HealthReadScope): Promise<unknown>;
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  const rows = (result as { rows?: unknown }).rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

function safeInt(value: unknown): number {
  const parsed = Number(value);
  if (value === null || value === undefined || !Number.isSafeInteger(parsed)) throw new Error(`CUSTOMER_HEALTH_INTEGER_OUT_OF_RANGE:${String(value)}`);
  return parsed;
}

const dataOf = (row: Record<string, unknown>): Record<string, unknown> =>
  (typeof row.data === 'object' && row.data !== null && !Array.isArray(row.data) ? (row.data as Record<string, unknown>) : {});

/** O primeiro texto preenchido entre as chaves; nenhum → `undefined`. */
function firstFilled(data: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}

const ownerCondition = (column: SQL, ownerId: string | null): SQL => (ownerId === null ? sql`TRUE` : sql`${column} = ${ownerId}`);
const epochMs = (column: SQL): SQL => sql`pg_catalog.floor(extract(epoch FROM ${column}) * 1000)::bigint::text`;

/** Registros de trabalho ligados a um cadastro (sem demonstração nem apagados). */
async function linkedRecords(tx: DatabaseTransaction, scope: HealthReadScope, resource: 'whatsapp' | 'tasks') {
  const rows = rowsOf(await tx.execute(sql`
    SELECT r.id::text AS id, ${epochMs(sql`r.updated_at`)} AS updated_ms,
           pg_catalog.jsonb_build_object('clientId', r.data -> 'clientId', 'contactId', r.data -> 'contactId', 'contactWaId', r.data -> 'contactWaId', 'status', r.data -> 'status',
             'slaDueAt', r.data -> 'slaDueAt', 'dueAt', r.data -> 'dueAt', 'dueDate', r.data -> 'dueDate', 'deadline', r.data -> 'deadline',
             'ownerId', r.data -> 'ownerId', 'bankAccountId', r.data -> 'bankAccountId', 'costCenterId', r.data -> 'costCenterId') AS data
      FROM public.workspace_records AS r
     WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.resource = ${resource} AND r.deleted_at IS NULL
       AND COALESCE(r.data -> '__demo', 'false'::jsonb) <> 'true'::jsonb
       AND (COALESCE(r.data ->> 'clientId', '') <> '' OR COALESCE(r.data ->> 'contactId', '') <> '')
     ORDER BY r.id`));
  return rows.flatMap((row) => {
    const data = dataOf(row);
    const customerId = firstFilled(data, ['clientId', 'contactId']);
    if (customerId === undefined) return [];
    const access: HealthRecordAccess = { ownerId: data.ownerId, bankAccountId: data.bankAccountId, costCenterId: data.costCenterId };
    return [{ id: String(row.id), customerId, updatedAtMs: safeInt(row.updated_ms), data, access }];
  });
}

export const postgresCustomerHealthReader: CustomerHealthReader = Object.freeze<CustomerHealthReader>({
  async customers(tx, scope, ownerId) {
    return rowsOf(await tx.execute(sql`
      SELECT p.id::text AS id, p.name, ${epochMs(sql`p.created_at`)} AS created_ms,
             (COALESCE(p.phone, '') ~ '[0-9]' OR COALESCE(p.mobile, '') ~ '[0-9]' OR EXISTS (SELECT 1 FROM public.party_contacts AS t
               WHERE t.tenant_id = p.tenant_id AND t.company_id = p.company_id AND t.party_id = p.id AND t.deleted_at IS NULL AND t.phone ~ '[0-9]')) AS has_phone
        FROM public.parties AS p
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.deleted_at IS NULL AND p.is_demo = false
         AND 'customer' = ANY (p.roles) AND ${ownerCondition(sql`p.owner_id`, ownerId)}
       ORDER BY p.id`)).map((row) => ({ id: String(row.id), name: String(row.name), createdAtMs: row.created_ms === null ? null : safeInt(row.created_ms), hasPhone: row.has_phone === true }));
  },

  async deals(tx, scope, ownerId) {
    // FIX-REV-B B4: ganho pela situação do negócio ou da etapa, nunca pelo nome dela ("Fechado perdido" não é ganho).
    return rowsOf(await tx.execute(sql`
      SELECT o.party_id::text AS customer_id, pg_catalog.count(*)::text AS deals,
             pg_catalog.bool_or(o.status = 'ganha' OR s.kind = 'ganha') AS won
        FROM public.crm_opportunities AS o
        JOIN public.crm_stages AS s ON s.tenant_id = o.tenant_id AND s.company_id = o.company_id AND s.pipeline_id = o.pipeline_id AND s.id = o.stage_id
       WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.deleted_at IS NULL AND o.is_demo = false
         AND o.party_id IS NOT NULL AND ${ownerCondition(sql`o.owner_id`, ownerId)}
       GROUP BY o.party_id ORDER BY o.party_id`)).map((row) => ({ customerId: String(row.customer_id), dealCount: safeInt(row.deals), won: row.won === true }));
  },

  async receivables(tx, scope) {
    const cutoff = overdueCutoff(scope.today);
    return rowsOf(await tx.execute(sql`
      SELECT d.party_id::text AS customer_id, pg_catalog.count(*)::text AS titles,
             pg_catalog.count(*) FILTER (WHERE i.status IN ('aberta', 'parcial') AND i.amount_cents > i.paid_cents AND i.due_date <= ${cutoff}::date)::text AS overdue,
             pg_catalog.count(*) FILTER (WHERE i.status = 'paga')::text AS paid
        FROM public.fin_installments AS i
        JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND d.direction = 'receber' AND d.party_id IS NOT NULL
       GROUP BY d.party_id ORDER BY d.party_id`)).map((row) => ({
      customerId: String(row.customer_id), titleCount: safeInt(row.titles), overdueCount: safeInt(row.overdue), paidCount: safeInt(row.paid),
    }));
  },

  async conversations(tx, scope) {
    const inbox = await inboxConversationLinks(tx, scope);
    const mirrored = new Set(inbox.flatMap((row) => (row.customerId === null || row.phone === null ? [] : [`${row.customerId}|${row.phone}`])));
    const legacy = (await linkedRecords(tx, scope, 'whatsapp')).filter(({ customerId, data }) => !mirrored.has(`${customerId}|${channelPhone(data.contactWaId)}`));
    return [
      ...inbox.map((row): HealthConversationRecord => ({
        id: row.id, customerId: row.customerId, ...(row.customerId === null ? { candidateIds: row.candidateIds } : {}), updatedAtMs: row.updatedAtMs, status: row.status,
        slaDueAt: row.dueAt, ownerId: row.assigneeId,
      })),
      ...legacy.map(({ id, customerId, updatedAtMs, data, access }): HealthConversationRecord =>
        ({ id, customerId, updatedAtMs, status: data.status, slaDueAt: firstFilled(data, ['slaDueAt']), ...access })),
    ];
  },

  async tasks(tx, scope) {
    return (await linkedRecords(tx, scope, 'tasks')).map(({ id, customerId, data, access }) =>
      ({ id, customerId, status: data.status, dueAt: firstFilled(data, ['dueAt', 'dueDate', 'deadline']), ...access }));
  },

  async settings(tx, scope) {
    const row = rowsOf(await tx.execute(sql`
      SELECT r.data FROM public.workspace_records AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.resource = 'health-score-settings' AND r.deleted_at IS NULL
       ORDER BY r.id LIMIT 1`))[0];
    return row === undefined ? null : row.data;
  },
});
