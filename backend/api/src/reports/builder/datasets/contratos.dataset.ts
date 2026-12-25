import { sql } from 'drizzle-orm';

import { decideAccess } from '../../../access-control/access-policy.js';
import { accessWithOwnerFilter, isOwnOnly, textInFilter, uuidInFilter } from '../compile.js';

import type { Dataset, DatasetDimension, DatasetFilter, DatasetMeasure } from '../dataset.types.js';

/*
 * F6-B3 — conjunto `contratos` (REQ-F6-010, REQ-F6-036): cobranças GERADAS dos contratos recorrentes
 * (`sales_contract_billings` + `sales_contracts`, migração 20261202000800) pela competência (`AAAA-MM`). O período
 * entra pelos meses (competência entre o mês do início e o do fim do período).
 *
 * Acesso = o do relatório de contratos (C3): `contracts.view`; "só os seus" → só os contratos do dono (`c.owner_id`).
 * O VALOR faturado exige também contas a receber da empresa inteira, a mesma decisão do relatório de contratos
 * (`financeVisibleFor`, R-F6-11): sem "só os seus" e sem centro de custo ou conta restritos (FIX-F6-W4). Sem isso a medida é recusada com 403 REPORT_DATASET_DENIED (a contagem de cobranças continua). Contratos não têm unidade de
 * negócio (limitação escrita).
 */

const FREQUENCIES = Object.freeze(['mensal', 'bimestral', 'trimestral', 'semestral', 'anual'] as const);
const CONTRACT_STATUSES = Object.freeze(['rascunho', 'ativo', 'suspenso', 'encerrado'] as const);

const BASE_JOINS = sql`FROM public.sales_contract_billings AS b
  JOIN public.sales_contracts AS c ON c.tenant_id = b.tenant_id AND c.company_id = b.company_id AND c.id = b.contract_id
  LEFT JOIN public.parties AS pa ON pa.tenant_id = c.tenant_id AND pa.company_id = c.company_id AND pa.id = c.party_id`;

export const CONTRATOS_DATASET: Dataset = Object.freeze<Dataset>({
  key: 'contratos',
  label: 'Cobranças dos contratos recorrentes',
  module: 'contratos',
  access: (actorId, access) => accessWithOwnerFilter(actorId, access, 'contracts'),
  base: (scope) => {
    const conditions = [sql`b.tenant_id = ${scope.tenantId}`, sql`b.company_id = ${scope.companyId}`, sql`b.status = 'gerada'`, sql`c.deleted_at IS NULL`];
    if (isOwnOnly(scope.access, 'contracts')) conditions.push(sql`c.owner_id = ${scope.actorId}`);
    return sql`${BASE_JOINS} WHERE ${sql.join(conditions, sql` AND `)}`;
  },
  periodColumn: () => sql`b.competence`,
  periodGrain: 'mes',
  periodBasis: 'competencia',
  dimensions: Object.freeze<DatasetDimension[]>([
    { key: 'cliente', label: 'Cliente', kind: 'texto', sql: sql`COALESCE(pa.name, 'Cliente sem cadastro')`, groupKey: sql`c.party_id` },
    { key: 'contrato', label: 'Contrato', kind: 'inteiro', sql: sql`c.number`, groupKey: sql`c.id` },
    { key: 'competencia', label: 'Competência', kind: 'mes', sql: sql`b.competence` },
    { key: 'periodicidade', label: 'Periodicidade', kind: 'texto', sql: sql`c.billing_frequency` },
    { key: 'situacao_contrato', label: 'Situação do contrato', kind: 'texto', sql: sql`c.status` },
  ]),
  measures: Object.freeze<DatasetMeasure[]>([
    {
      key: 'valor_faturado', metricKey: 'contratos_faturado', label: 'Faturado dos contratos na competência', kind: 'centavos',
      // numeric(14,2) × 100 é exato.
      aggregate: { fn: 'sum', expr: sql`(b.amount * 100)::bigint` },
      requires: {
        allowed: (scope) => decideAccess(scope.actorId, scope.access, { resource: 'finance_receivables', action: 'view', record: {} }).allowed,
        reason: 'finance_receivables',
      },
    },
    { key: 'cobrancas_quantidade', metricKey: 'contratos_cobrancas_quantidade', label: 'Cobranças geradas dos contratos', kind: 'inteiro', aggregate: { fn: 'count', expr: sql`b.id` } },
  ]),
  filters: Object.freeze<DatasetFilter[]>([
    { key: 'cliente', label: 'Clientes', kind: 'em_lista', valueType: 'uuid', sql: uuidInFilter(sql`c.party_id`) },
    { key: 'periodicidade', label: 'Periodicidades', kind: 'em_lista', valueType: 'lista_fechada', allowedValues: FREQUENCIES, sql: textInFilter(sql`c.billing_frequency`) },
    { key: 'situacao_contrato', label: 'Situações do contrato', kind: 'em_lista', valueType: 'lista_fechada', allowedValues: CONTRACT_STATUSES,
      sql: textInFilter(sql`c.status`) },
  ]),
  limitations: Object.freeze<string[]>([
    'Cobranças geradas pela competência (mês); cobrança cancelada não entra. O período vale pelos meses inteiros que toca.',
    'Faturado = valor da cobrança gerada; a conferência com os títulos de origem contrato é do relatório de contratos (C3).',
    'Receita recorrente mensal (mensalizada por contrato) não é soma de cobranças: está no relatório de contratos (C3).',
    'Contratos não têm unidade de negócio: o conjunto soma a empresa inteira (ou só os contratos de quem vê, no perfil "só os seus").',
  ]),
  partial: (scope) => isOwnOnly(scope.access, 'contracts'),
});
