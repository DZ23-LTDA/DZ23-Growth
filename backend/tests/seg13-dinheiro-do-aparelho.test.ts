import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * SEG-13: todo campo de dinheiro ou percentual que uma rota aceita está nesta lista, com a conferência que o servidor faz. Campo novo
 * deixa o teste vermelho até alguém dizer como ele é conferido. Total, líquido, comissão e imposto não vêm do aparelho: o servidor calcula.
 *
 *   alcada     preço ou desconto digitado; o servidor soma e mede contra a referência e o limite da empresa
 *   conferido  o servidor compara com o que ele tem (saldo, soma das parcelas, total da nota, venda) e recusa a diferença
 *   digitado   fato que só a pessoa conhece (custo do fornecedor, frete, contagem da gaveta); o servidor faz toda a conta em cima dele
 *   cadastro   configuração da empresa, gravada só por quem tem a permissão dela
 *   filtro     só escolhe o que aparece na tela
 *   resposta   sai do servidor, não entra
 */
type Check = 'alcada' | 'conferido' | 'digitado' | 'cadastro' | 'filtro' | 'resposta';
const FIELDS: Record<string, Partial<Record<Check, string>>> = {
  'plugins/banking-statements.ts': { digitado: 'amountCents' },
  'plugins/finance-recurrences.ts': { digitado: 'amountCents', cadastro: 'fineBp interestMonthlyBp' },
  'plugins/finance-setup.ts': { cadastro: 'openingBalanceCents defaultFineBp defaultInterestMonthlyBp' },
  'plugins/fiscal-bell.ts': { resposta: 'totalCents' },
  'plugins/fiscal-dce.ts': { digitado: 'unitValueCents' },
  'plugins/fiscal-documents.ts': { digitado: 'unitPriceCents amountCents' },
  'plugins/fiscal-manifests.ts': { digitado: 'valueCents' },
  'plugins/fiscal-profile.ts': { cadastro: 'ratePpm baseReductionPpm' },
  'plugins/fiscal-received-payables.ts': { conferido: 'amountCents' },
  'plugins/fiscal-returns.ts': { digitado: 'amountCents settledByHandCents' },
  'plugins/fiscal-transport.ts': { digitado: 'valueCents serviceValueCents', conferido: 'receivableCents' },
  'plugins/inventory-production.ts': { digitado: 'extraCostCents' },
  'plugins/inventory-v2.ts': { digitado: 'valueCents' },
  'plugins/payments-batches.ts': { cadastro: 'minCents maxCents' },
  'plugins/payments-mandates.ts': { cadastro: 'maxAmountCents' },
  'plugins/pos-reports.ts': { resposta: 'totalCents discountCents averageTicketCents canceledTotalCents amountCents' },
  'plugins/pos-sync.ts': { alcada: 'unitPriceCents discountCents', conferido: 'amountCents changeCents' },
  'plugins/pos-tef.ts': { conferido: 'amountCents' },
  'plugins/pos-v2-sales.ts': { alcada: 'unitPriceCents discountCents', conferido: 'amountCents changeCents' },
  'plugins/pos-v2.ts': { digitado: 'informedCents initialAmountCents amountCents' },
  'plugins/purchases-orders.ts': { digitado: 'unitPriceCents discountCents ipiCents icmsStCents freightCents insuranceCents otherCents', conferido: 'percentPpm', cadastro: 'minTotalCents' },
  'plugins/purchases-quotations.ts': { digitado: 'unitPriceCents' },
  'plugins/purchases-receipts.ts': { digitado: 'unitPriceCents discountCents icmsCents ipiCents icmsStCents freightCents insuranceCents otherCents', conferido: 'chargedCents' },
  'plugins/recurring-contracts-adjustments.ts': { alcada: 'percentBp' },
  'plugins/service-orders.ts': { digitado: 'unitPriceCents discountCents' },
  'routes/billing/billing.schemas.ts': { conferido: 'amountNowCents' },
  'routes/catalog/catalog.schemas.ts': { cadastro: 'salePriceCents costPriceCents unitPriceCents' },
  'routes/crm/crm.schemas.ts': { digitado: 'probabilityBp valueCents', alcada: 'unitPriceCents discountCents' },
  'routes/finance/reconciliation.schemas.ts': { conferido: 'principalCents fineCents interestCents discountCents', cadastro: 'amountMinCents amountMaxCents' },
  'routes/finance/titles.schemas.ts': { conferido: 'amountCents principalCents fineCents interestCents discountCents', digitado: 'adjustmentCents', cadastro: 'fineBp interestMonthlyBp' },
  'routes/parties/parties.schemas.ts': { cadastro: 'creditLimitCents' },
  'routes/pricing/pricing.schemas.ts': { cadastro: 'priceCents adjustmentBp defaultCommissionBp percentBp maxDiscountBp' },
  'routes/recurring-contracts/contracts.schemas.ts': { alcada: 'unitPriceCents discountCents', conferido: 'expectedTotalCents', cadastro: 'percentBp' },
  'routes/sales/sales.schemas.ts': { alcada: 'unitPriceCents discountCents', conferido: 'amountCents expectedTotalCents', digitado: 'freightCents otherCostsCents' },
};

const root = join(import.meta.dirname, '../api/src');
const files = (folder: string): string[] => readdirSync(join(root, folder), { withFileTypes: true, recursive: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.ts')).map((entry) => join(entry.parentPath, entry.name));
/** Campos de dinheiro com validação de entrada: `nomeCents: z.…` ou `nomeCents: CONSTANTE` nos arquivos que usam zod. */
function accepted(): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const path of ['plugins', 'routes'].flatMap(files)) {
    const source = readFileSync(path, 'utf8');
    if (!source.includes("from 'zod'")) continue;
    const names = [...source.matchAll(/\b(\w*(?:Cents|Bp|Ppm))\??:\s*(?:z\s*\.|[A-Z][A-Z_0-9]+\b|amount\b)/g)].map((match) => match[1]!);
    if (names.length > 0) found.set(relative(root, path).split(sep).join('/'), new Set(names));
  }
  return found;
}

describe('SEG-13: o dinheiro que chega do aparelho', () => {
  const found = accepted();

  it('cada campo aceito tem a conferência do servidor declarada', () => {
    const listed = Object.fromEntries(Object.entries(FIELDS).map(([file, checks]) => [file, Object.values(checks).flatMap((names) => names.split(' ')).sort()]));
    expect(Object.fromEntries([...found].map(([file, names]) => [file, [...names].sort()]).sort())).toEqual(listed);
  });

  it('total, líquido, comissão e imposto calculado não são aceitos em nenhuma rota', () => {
    const computed = /^(?:total|subtotal|net|gross|commission|tax|due|balance|paid)\w*Cents$/i;
    const sent = [...found].filter(([file]) => FIELDS[file]?.resposta === undefined).flatMap(([file, names]) => [...names].filter((name) => computed.test(name)).map((name) => `${file}: ${name}`));
    expect(sent).toEqual([]);
  });
});
