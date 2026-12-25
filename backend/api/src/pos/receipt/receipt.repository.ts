import { sql } from 'drizzle-orm';

import { readCompanyTimeZone } from '../../companies/business-time-zone.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { PartyRole } from '../../parties/index.js';
import type { SaleV2Scope } from '../sales-v2/index.js';

/** De quem é o caixa: empresa, estabelecimento do terminal e fuso. */
export interface ReceiptIdentity {
  timeZone: string;
  terminal: string | null;
  companyName: string;
  legalName: string | null;
  cnpj: string | null;
  phone: string | null;
  street: string | null;
  number: string | null;
  complement: string | null;
  district: string | null;
  city: string | null;
  uf: string | null;
  postalCode: string | null;
  establishment: { name: string; cnpj: string; street: string | null; number: string | null; complement: string | null; district: string | null; uf: string | null; postalCode: string | null } | null;
}

export interface ReceiptClient { name: string; document: { kind: 'cpf' | 'cnpj'; value: string } | null; roles: PartyRole[]; ownerId: string }

/** Leituras do comprovante, na transação de quem chama (dz23_app, RLS da empresa e das unidades). */
export interface ReceiptReader<Tx> {
  identity(tx: Tx, scope: SaleV2Scope, terminalId: string | null): Promise<ReceiptIdentity>;
  /** `soldOfflineAt`: a hora em que a venda foi feita sem internet; `null` = venda com internet. */
  facts(tx: Tx, scope: SaleV2Scope, saleId: string): Promise<{ operator: string | null; soldOfflineAt: string | null }>;
  client(tx: Tx, scope: SaleV2Scope, clientId: string): Promise<ReceiptClient | null>;
  /** Vias já registradas na trilha, na ordem em que saíram. */
  prints(tx: Tx, scope: SaleV2Scope, saleId: string): Promise<Array<{ printId: string; copy: number }>>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

export function postgresReceiptReader(): ReceiptReader<DatabaseTransaction> {
  return {
    async facts(tx, scope, saleId) {
      const result = await tx.execute(sql`SELECT s.sold_at, r.operator FROM public.pos_sales AS s
          LEFT JOIN public.pos_cash_registers AS r ON r.tenant_id = s.tenant_id AND r.company_id = s.company_id AND r.id = s.register_id
         WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.id = ${saleId}::uuid`);
      const row = (result.rows[0] ?? {}) as Record<string, unknown>;
      return { operator: text(row.operator), soldOfflineAt: row.sold_at instanceof Date ? row.sold_at.toISOString() : typeof row.sold_at === 'string' ? new Date(row.sold_at).toISOString() : null };
    },

    async identity(tx, scope, terminalId) {
      const result = await tx.execute(sql`
        SELECT t.name AS terminal, c.name AS company, cs.trade_name, cs.legal_name, cs.cnpj, cs.phone, cs.address, cs.address_number,
               cs.complement, cs.neighborhood, cs.city, cs.state, cs.postal_code,
               e.id::text AS e_id, e.name AS e_name, e.cnpj AS e_cnpj, e.street AS e_street, e.address_number AS e_number, e.complement AS e_complement,
               e.district AS e_district, e.uf AS e_uf, e.postal_code AS e_postal_code
          FROM (SELECT ${scope.tenantId}::text AS tenant_id, ${scope.companyId}::text AS company_id) AS s
          LEFT JOIN public.pos_terminals AS t ON t.tenant_id = s.tenant_id AND t.company_id = s.company_id AND t.id = ${terminalId}::uuid
          LEFT JOIN public.companies AS c ON c.tenant_id = s.tenant_id AND c.id::text = s.company_id
          LEFT JOIN public.company_settings AS cs ON cs.tenant_id = s.tenant_id AND cs.company_id = s.company_id AND cs.deleted_at IS NULL
          LEFT JOIN public.company_establishments AS e ON e.tenant_id = s.tenant_id AND e.company_id = s.company_id AND e.id = t.establishment_id`);
      const row = (result.rows[0] ?? {}) as Record<string, unknown>;
      return {
        timeZone: await readCompanyTimeZone(tx, scope),
        terminal: text(row.terminal),
        companyName: text(row.trade_name) ?? text(row.legal_name) ?? text(row.company) ?? 'Empresa', legalName: text(row.legal_name), cnpj: text(row.cnpj), phone: text(row.phone),
        street: text(row.address), number: text(row.address_number), complement: text(row.complement), district: text(row.neighborhood), city: text(row.city), uf: text(row.state),
        postalCode: text(row.postal_code),
        establishment: row.e_id ? {
          name: String(row.e_name), cnpj: String(row.e_cnpj), street: text(row.e_street), number: text(row.e_number), complement: text(row.e_complement),
          district: text(row.e_district), uf: text(row.e_uf), postalCode: text(row.e_postal_code),
        } : null,
      };
    },

    async client(tx, scope, clientId) {
      // Venda antiga pode ter texto livre no lugar do id: não é um cadastro e não vai para o papel.
      if (!UUID.test(clientId)) return null;
      const result = await tx.execute(sql`
        SELECT p.name, p.document_kind, p.document_value, p.roles, p.owner_id FROM public.parties AS p
         WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id = ${clientId.toLowerCase()}::uuid AND p.deleted_at IS NULL`);
      const row = result.rows[0] as { name: string; document_kind: string | null; document_value: string | null; roles: PartyRole[]; owner_id: string } | undefined;
      if (!row) return null;
      const kind = row.document_kind === 'cpf' || row.document_kind === 'cnpj' ? row.document_kind : null;
      return { name: row.name, document: kind && row.document_value ? { kind, value: row.document_value } : null, roles: row.roles ?? [], ownerId: row.owner_id };
    },

    async prints(tx, scope, saleId) {
      const result = await tx.execute(sql`
        SELECT a.changes -> 'printId' ->> 1 AS print_id, (a.changes -> 'via' ->> 1)::int AS copy FROM public.audit_trail AS a
         WHERE a.tenant_id = ${scope.tenantId} AND a.company_id = ${scope.companyId} AND a.resource = 'pos_sales' AND a.record_id = ${saleId}
           AND a.action IN ('pos.receipt.printed', 'pos.receipt.reprinted')
         ORDER BY 2, a.id`);
      return (result.rows as Array<{ print_id: string | null; copy: number | null }>).map((row) => ({ printId: row.print_id ?? '', copy: Number(row.copy ?? 0) }));
    },
  };
}