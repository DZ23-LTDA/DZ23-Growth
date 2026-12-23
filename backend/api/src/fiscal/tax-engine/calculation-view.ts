/**
 * F4-SRV-TELAS (C1): impostos por item e totais da nota, lidos do SNAPSHOT do cálculo gravado na emissão (C1,
 * `fiscal_tax_calculations`), com a fonte de cada alíquota — a mesma frase da prévia (`RuleSourceView`).
 *
 * Nada é recalculado: as linhas, os totais e as regras (id + versão) são as do snapshot. A fonte vem da regra exata que
 * decidiu (catálogo nacional com ato oficial ou regra da empresa validada pelo contador); a regra de operação (C2) e a
 * linha da TIPI se explicam pelo próprio id gravado. Regra que não se acha mais (nunca deveria: regras não são apagadas)
 * aparece como "desconhecida", com o id — nunca inventada.
 */

import { sql } from 'drizzle-orm';

import { originalNoteSource } from './preview.service.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { TaxCalculationSnapshot, TaxCalculationTaxLine } from './calculation.repository.js';
import type { RuleSourceView } from './preview.service.js';

export interface CalculationRuleRef {
  id: string;
  version: number;
}

/** Fonte das regras do snapshot (chave `id@versão`); regra fora do mapa vira "desconhecida" ou é explicada pelo id. */
export interface CalculationRuleSources<Tx = unknown> {
  sources(tx: Tx, scope: { tenantId: string; companyId: string }, rules: CalculationRuleRef[]): Promise<ReadonlyMap<string, RuleSourceView>>;
}

export interface CalculationTaxLineView extends Omit<TaxCalculationTaxLine, 'ruleId' | 'ruleVersion'> {
  /** `id@vN` da regra que decidiu. */
  rule: string;
  source: RuleSourceView;
}

export interface FiscalCalculationView {
  id: string;
  factDate: string;
  knownAt: string;
  engineVersion: string;
  roundingRule: string;
  /** Modelo calculado (nfe, nfce, nfse, nfse_nacional…), quando o snapshot guarda. */
  model: string | null;
  /** FIX-O13 (item 6): `description` do item quando o snapshot guarda (cálculos anteriores: `null`). */
  items: Array<{ itemId: string; description: string | null; cfop: string | null; taxes: CalculationTaxLineView[] }>;
  /** Totais do snapshot como gravados (por imposto: base e valor; e os do documento), em centavos inteiros. */
  totals: Record<string, unknown>;
  rules: Array<{ id: string; version: number; source: RuleSourceView }>;
  warnings: string[];
}

const labelOf = (act: string, article: string | null) => `${act}${article ? `, ${article}` : ''}`;

/** Fonte explicada pelo próprio id (regra de operação da C2 e linha da TIPI), igual à prévia. */
function sourceFromId(ruleId: string, version: number, taxKind?: string): RuleSourceView | null {
  if (ruleId.startsWith('operacao:')) {
    const act = `Regra de operação v${version} (configuração da empresa)`;
    return { kind: 'regra_operacao', status: 'configurada_empresa', act, article: null, url: null, documentSha256: null, validatedBy: null, label: act };
  }
  if (ruleId.startsWith('tipi:')) {
    const [, ncm, validFrom] = ruleId.split(':');
    const article = `NCM ${ncm ?? ''}, linha vigente desde ${validFrom ?? ''}`;
    return { kind: 'tabela_oficial', status: 'tabela_oficial', act: 'Tabela TIPI', article, url: null, documentSha256: null, validatedBy: null, label: labelOf('Tabela TIPI', article) };
  }
  return originalNoteSource(ruleId, taxKind);
}

const unknownSource = (ruleId: string): RuleSourceView => ({
  kind: 'desconhecida', status: 'desconhecida', act: ruleId, article: null, url: null, documentSha256: null, validatedBy: null, label: ruleId,
});

export async function calculationView<Tx>(tx: Tx, scope: { tenantId: string; companyId: string }, snapshot: TaxCalculationSnapshot,
  sources: CalculationRuleSources<Tx>): Promise<FiscalCalculationView> {
  const found = await sources.sources(tx, scope, snapshot.rules.map((rule) => ({ id: rule.id, version: rule.version })));
  const sourceOf = (id: string, version: number, taxKind?: string) => found.get(`${id}@${version}`) ?? sourceFromId(id, version, taxKind) ?? unknownSource(id);
  const result = snapshot.result as TaxCalculationSnapshot['result'] & { warnings?: unknown; model?: unknown };
  return {
    id: snapshot.id,
    factDate: snapshot.factDate,
    knownAt: snapshot.knownAt,
    engineVersion: snapshot.engineVersion,
    roundingRule: snapshot.roundingRule,
    model: typeof result.model === 'string' ? result.model : null,
    items: result.items.map((item) => ({
      itemId: item.itemId,
      description: typeof item.description === 'string' && item.description.trim() !== '' ? item.description : null,
      cfop: typeof item.cfop === 'string' ? item.cfop : null,
      taxes: item.taxes.map(({ ruleId, ruleVersion, ...line }) => ({ ...line, rule: `${ruleId}@v${ruleVersion}`, source: sourceOf(ruleId, ruleVersion, line.taxKind) })),
    })),
    totals: structuredClone(result.totals),
    rules: snapshot.rules.map((rule) => ({ id: rule.id, version: rule.version, source: sourceOf(rule.id, rule.version) })),
    warnings: Array.isArray(result.warnings) ? result.warnings.filter((warning): warning is string => typeof warning === 'string') : [],
  };
}

/* ------------------------------------------------------------------------------------------------
 * Postgres: catálogo nacional (`fiscal_tax_rules`) e regras da empresa (`fiscal_company_tax_rules`, RLS)
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };
type SourceRow = {
  rule_id: string; version: number; scope_kind: string; source_status: RuleSourceView['status']; source_act: string; source_article: string | null;
  source_url: string | null; source_document_sha256: string | null; validated_by: string | null;
};

export class PostgresCalculationRuleSources implements CalculationRuleSources<DatabaseTransaction> {
  async sources(tx: DatabaseTransaction, scope: { tenantId: string; companyId: string }, rules: CalculationRuleRef[]): Promise<ReadonlyMap<string, RuleSourceView>> {
    const wanted = rules.filter((rule) => typeof rule.id === 'string' && rule.id !== '' && Number.isSafeInteger(rule.version) && sourceFromId(rule.id, rule.version) === null);
    if (wanted.length === 0) return new Map();
    const match = (alias: string) => sql.join(wanted.map((rule) => sql`(${sql.raw(alias)}.rule_id::text = ${rule.id} AND ${sql.raw(alias)}.version = ${rule.version})`), sql` OR `);
    const result = await (tx as unknown as Executor).execute(sql`
      SELECT r.rule_id::text AS rule_id, r.version, r.scope_kind, r.source_status, r.source_act, r.source_article, r.source_url, r.source_document_sha256, r.validated_by
        FROM public.fiscal_tax_rules AS r WHERE ${match('r')}
      UNION ALL
      SELECT c.rule_id::text AS rule_id, c.version, c.scope_kind, c.source_status, c.source_act, c.source_article, c.source_url, c.source_document_sha256, c.validated_by
        FROM public.fiscal_company_tax_rules AS c WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND (${match('c')})`);
    const map = new Map<string, RuleSourceView>();
    for (const row of result.rows as SourceRow[]) {
      const company = row.scope_kind === 'empresa' || row.scope_kind === 'estabelecimento';
      map.set(`${row.rule_id}@${Number(row.version)}`, {
        kind: company ? 'empresa' : 'catalogo', status: row.source_status, act: row.source_act, article: row.source_article,
        url: row.source_url ? row.source_url : null, documentSha256: row.source_document_sha256 ? row.source_document_sha256 : null,
        validatedBy: row.validated_by, label: labelOf(row.source_act, row.source_article),
      });
    }
    return map;
  }
}
