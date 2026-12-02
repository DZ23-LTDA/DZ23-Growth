import { normalizeFiscalCode } from '../../../../shared/src/fiscal-codes.js';
import { validateCatalogItem } from '../../catalog/catalog-rules.js';
import { RowErrors, maxLength, money, text } from './target.js';

import type { CatalogFiscalInput, CatalogItemInput } from '../../catalog/catalog.types.js';
import type { ImportTargetDefinition, NormalizeOutcome, RowValues } from './target.js';

/**
 * F2-E1: linha da planilha → item simples do catálogo (produto ou serviço). Preço pela A3 (centavos,
 * valor ambíguo recusado); NCM/CEST/NBS com ou sem máscara (A5); no fim, as regras do catálogo (B2)
 * decidem o resto. F2-FIX15: o NCM e o CEST também são conferidos na tabela oficial carregada na A5
 * (`fiscalCodes`, consultado pelo motor da importação), como na tela do item (B4).
 * Variação e kit não entram por planilha: cadastre na tela do item.
 */
const FISCAL_COLUMNS = { ncm: 'ncm', cest: 'cest', nbs: 'nbs' } as const;

/** F2-FIX15: códigos conferidos na tabela oficial na prévia da importação. */
const OFFICIAL_TABLE_CODES = [{ field: 'ncm', label: 'NCM' }, { field: 'cest', label: 'CEST' }] as const;

/** Campo da regra do catálogo → campo da planilha. */
const RULE_FIELD: Readonly<Record<string, string>> = {
  name: 'name',
  sku: 'sku',
  unit: 'unit',
  gtin: 'gtin',
  salePriceCents: 'salePrice',
  costPriceCents: 'costPrice',
  description: 'description',
  'fiscal.ncm': 'ncm',
  'fiscal.cest': 'cest',
  'fiscal.nbs': 'nbs',
  'fiscal.origin': 'origin',
  'fiscal.serviceCodeLc116': 'serviceCodeLc116',
};

function lc116(raw: string): string | null {
  const match = /^(\d{1,2})[.,]?(\d{2})$/u.exec(raw.replace(/\s/gu, ''));
  return match ? `${match[1]!.padStart(2, '0')}.${match[2]}` : null;
}

export function catalogTarget(target: 'produtos' | 'servicos'): ImportTargetDefinition {
  const type = target === 'produtos' ? 'produto' : 'servico';
  return {
    target,
    writer: 'catalog',
    normalize(values: RowValues): NormalizeOutcome {
      const errors = new RowErrors();
      const name = text(values, 'name');
      if (name === undefined && values.has('name')) errors.add(values.get('name'), 'name', 'preencha o nome do item.');
      const sku = text(values, 'sku');
      if (sku === undefined && values.has('sku')) errors.add(values.get('sku'), 'sku', 'preencha o código (SKU) do item.');

      const input: CatalogItemInput = {
        type,
        format: 'simples',
        name: name ?? '',
        sku: sku ?? '',
        unit: (text(values, 'unit') ?? 'UN').toUpperCase(),
        salePriceCents: money(values, 'salePrice', errors) ?? 0,
      };
      const cost = money(values, 'costPrice', errors);
      if (cost !== undefined) input.costPriceCents = cost;
      const gtin = text(values, 'gtin');
      if (gtin !== undefined) input.gtin = gtin.replace(/\s/gu, '');
      const description = maxLength(values, 'description', errors, 10_000, 'Descrição');
      if (description !== undefined) input.description = description;

      const fiscal: CatalogFiscalInput = {};
      for (const [field, codeType] of Object.entries(FISCAL_COLUMNS) as Array<[keyof typeof FISCAL_COLUMNS, 'ncm' | 'cest' | 'nbs']>) {
        const raw = text(values, field);
        if (raw === undefined) continue;
        const code = normalizeFiscalCode(codeType, raw);
        if (code === null) errors.add(values.get(field), field, `${field.toUpperCase()} em formato errado ("${raw}"). Confira os dígitos.`);
        else fiscal[field] = code;
      }
      const origin = text(values, 'origin');
      if (origin !== undefined) {
        if (!/^[0-8]$/u.test(origin)) errors.add(values.get('origin'), 'origin', `origem inválida ("${origin}"). Use um número de 0 a 8 (0 = nacional).`);
        else fiscal.origin = Number(origin);
      }
      const service = text(values, 'serviceCodeLc116');
      if (service !== undefined) {
        const code = lc116(service);
        if (code === null) errors.add(values.get('serviceCodeLc116'), 'serviceCodeLc116', `código do serviço inválido ("${service}"). Use o item da LC 116, como 06.01.`);
        else fiscal.serviceCodeLc116 = code;
      }
      if (Object.keys(fiscal).length > 0) input.fiscal = fiscal;

      if (name !== undefined && sku !== undefined) {
        for (const issue of validateCatalogItem(input)) {
          if (issue.severity !== 'error') continue;
          const field = issue.field ? RULE_FIELD[issue.field] : undefined;
          if (field && errors.list.some((existing) => existing.field === field)) continue;
          errors.add(field ? values.get(field) : undefined, field ?? 'linha', issue.message.charAt(0).toLowerCase() + issue.message.slice(1));
        }
      }
      const ok = errors.list.length === 0 && name !== undefined && sku !== undefined;
      return {
        normalized: ok ? (input as unknown as Record<string, unknown>) : null,
        errors: errors.list,
        key: sku === undefined ? null : `sku:${sku.toLowerCase()}`,
        keyLabel: 'código (SKU)',
        keyColumn: values.get('sku')?.column ?? null,
      };
    },
    fiscalCodes(normalized) {
      const fiscal = (normalized as unknown as CatalogItemInput).fiscal ?? {};
      return OFFICIAL_TABLE_CODES.flatMap(({ field, label }) => {
        const code = fiscal[field];
        return typeof code === 'string' && code !== '' ? [{ field, type: field, label, code }] : [];
      });
    },
  };
}
