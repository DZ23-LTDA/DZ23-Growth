import { updateContractBodySchema } from '../../api/src/routes/recurring-contracts/contracts.schemas.js';
import { updatePriceListBodySchema } from '../../api/src/routes/pricing/pricing.schemas.js';
import { z } from 'zod';

import type { FunctionCard } from '../../api/src/function-catalog/types.js';

/*
 * F7-LOTE-IA: fichas de AÇÃO que mudam valor num registro que outra pessoa pode estar editando. Só do teste: nenhuma está no catálogo (R-F7-84).
 * Terminam com a pessoa, porque estas rotas não usam chave de repetição.
 */
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- a entrada já passou pelo esquema da rota
const base = {
  keywords: [], foreignText: false, countItems: () => 1, resultItems: () => 1, maxItems: 1, directory: false, since: 1, version: 1, description: 'Prova.', risk: 'tela', exception: 'dinheiro', writesOnce: true, retry: { kind: 'unica' }, amountCents: 'sem_valor',
  // Tabela de preço e recorrência vêm dentro do próprio nome.
  fromBefore: (_input: unknown, before: Json) => ({ version: (before.priceList ?? before.recurrence ?? before).version }),
} as const;
const params = z.strictObject({ id: z.uuid() });
const outside = 'a regra vale para as próximas cobranças';

export const CONTRATO: FunctionCard = {
  ...base, key: 'vendas.prova_contrato', title: 'Mudar o contrato', route: 'PATCH /api/sales/contracts/:id', groups: ['vender_cobrar'], area: 'vendas',
  input: { params, body: updateContractBodySchema.pick({ version: true, adjustment: true }) }, preview: { kind: 'registro', route: 'GET /api/sales/contracts/:id' }, records: (input: Json) => [{ table: 'sales_contracts', id: input.params.id }],
  fields: { version: 'servidor', 'adjustment.mode': { label: 'Reajuste', as: 'texto' }, 'adjustment.index': { label: 'Índice', as: 'texto' }, 'adjustment.month': { label: 'Mês', as: 'quantidade' }, 'adjustment.percentBp': { label: 'Percentual', as: 'percentual' } },
  describe: (_input, before: Json) => ({ summary: `Mudar o reajuste do contrato nº ${before.number}.`, effects: [outside], reversible: true }),
};
export const TABELA: FunctionCard = {
  ...base, key: 'vendas.prova_tabela', title: 'Mudar a tabela de preço', route: 'PATCH /api/price-lists/:id', groups: ['vender_cobrar'], area: 'vendas',
  input: { params, body: updatePriceListBodySchema.pick({ version: true, adjustmentBp: true }) }, preview: { kind: 'registro', route: 'GET /api/price-lists/:id' }, records: (input: Json) => [{ table: 'price_lists', id: input.params.id }],
  fields: { version: 'servidor', adjustmentBp: { label: 'Ajuste', as: 'percentual' } },
  describe: () => ({ summary: 'Mudar o ajuste da tabela de preço.', effects: [outside], reversible: true }),
};
const line = z.strictObject({ categoryId: z.uuid(), amountCents: z.number().int().positive() });
export const RECORRENCIA: FunctionCard = {
  ...base, key: 'financeiro.prova_recorrencia', title: 'Mudar a recorrência', route: 'PATCH /api/finance/recurrences/:id', groups: ['financeiro'], area: 'financeiro',
  input: { params, body: z.strictObject({ version: z.string().optional(), template: z.strictObject({ allocations: z.array(line) }) }) }, preview: { kind: 'registro', route: 'GET /api/finance/recurrences/:id' }, records: (input: Json) => [{ table: 'fin_recurrences', id: input.params.id }],
  fields: { version: 'servidor', 'template.allocations[].categoryId': { label: 'Categoria', as: 'registro', table: 'fin_categories' }, 'template.allocations[].amountCents': { label: 'Valor', as: 'centavos', outsideAmount: outside } },
  describe: () => ({ summary: 'Mudar o valor da recorrência.', effects: [outside], reversible: true }),
};
export const COM_VERSAO: ReadonlyMap<string, FunctionCard> = new Map([CONTRATO, TABELA, RECORRENCIA].map((card) => [card.key, card]));
