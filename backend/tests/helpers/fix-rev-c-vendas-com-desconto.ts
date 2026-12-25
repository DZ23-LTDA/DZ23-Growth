import { variantDisplayName } from '../../api/src/pos/pos-catalog.port.js';
import { allocateProportionally } from '../../shared/src/money.js';
import { divideRoundHalfEven } from '../../shared/src/rounding.js';
import { espelhoDe, sementeFixa } from './f6-vendas-em-massa.js';

import type { EstoqueScope } from './f5-estoque-integracao.js';
import type { LinhaCaixa, VendaCaixa, VendaVendas } from './f6-vendas-em-massa.js';

/*
 * FIX-REV-C 1B-3: vendas do caixa COM desconto (do item e da venda), variações, valores empatados, quantidades com 3 casas, canceladas, apagadas e
 * de outros meses, mais vendas de Vendas e espelhos; e a conta de referência em TypeScript, com o mesmo `allocateProportionally`
 * do relatório do caixa. Semente fixa: os dados são sempre os mesmos. Dados SINTETICOS.
 */
export interface Cadastro { produtos: ReadonlyArray<{ id: string; nome: string }>; terminal: string; register: string; cliente: string }

/** Valor de cada linha do caixa em centavos: arredondamento meio par, menos o desconto do item e a parte do desconto da venda. */
export function valoresDasLinhas(sale: VendaCaixa): number[] {
  const totals = sale.lines.map((line) => Number(divideRoundHalfEven(BigInt(Math.round(Number(line.quantity) * 1000)) * BigInt(line.unit_price_cents), 1000n)) - line.discount_cents);
  const shares = sale.discount_cents > 0 && totals.some((value) => value > 0) ? allocateProportionally(sale.discount_cents, totals) : totals.map(() => 0);
  return totals.map((value, index) => value - shares[index]!);
}

export function vendasComDesconto(scope: EstoqueScope, cadastro: Cadastro, input: { caixa: number; vendas: number; seed: number }): { caixa: VendaCaixa[]; vendas: VendaVendas[] } {
  const rnd = sementeFixa(input.seed);
  const caixa = Array.from({ length: input.caixa }, (_, n): VendaCaixa => {
    const month = rnd.pick(['2026-10', '2026-11', '2026-12', '2026-12', '2026-12']);
    const date = `${month}-${String(rnd.int(1, 19)).padStart(2, '0')}`;
    const same = rnd.chance(0.3) ? rnd.int(1, 999) : null;
    const lines = Array.from({ length: rnd.int(1, 7) }, (_unused, index): LinhaCaixa => {
      const product = rnd.pick(cadastro.produtos);
      const quantity = same === null && rnd.chance(0.4) ? (rnd.int(1, 9_999) / 1000).toFixed(3) : '1.000';
      const unit = same ?? rnd.int(1, 25_000);
      const gross = Number(divideRoundHalfEven(BigInt(Math.round(Number(quantity) * 1000)) * BigInt(unit), 1000n));
      // Um item de brinde (desconto igual ao valor) aparece de vez em quando: linha de R$ 0,00 no rateio.
      const discount = rnd.chance(0.1) ? gross : rnd.chance(0.2) ? rnd.int(0, gross) : 0;
      // Metade das vendas grava os itens no mesmo instante: o empate é decidido pelo id, como no relatório do caixa.
      return { id: rnd.uuid(), product_id: product.id, name: `${product.nome} no caixa`, quantity, unit_price_cents: unit, discount_cents: discount, created_at: `${date}T15:00:0${n % 2 === 0 ? 0 : index}.000Z` };
    });
    lines.sort((left, right) => left.created_at.localeCompare(right.created_at) || left.id.localeCompare(right.id));
    const sum = lines.reduce((total, line) => total + Number(divideRoundHalfEven(BigInt(Math.round(Number(line.quantity) * 1000)) * BigInt(line.unit_price_cents), 1000n)) - line.discount_cents, 0);
    const discount = rnd.chance(0.65) ? rnd.int(0, sum) : 0;
    return { id: rnd.uuid(), register_id: cadastro.register, terminal_id: cadastro.terminal, business_unit_id: null, client_id: rnd.chance(0.3) ? cadastro.cliente : null,
      status: rnd.chance(0.08) ? 'cancelada' : 'concluida', discount_cents: discount, total_cents: sum - discount, created_at: `${date}T15:00:00.000Z`, business_date: date,
      deleted_at: rnd.chance(0.03) ? '2026-12-19T12:00:00.000Z' : null, lines };
  });
  const vendas = Array.from({ length: input.vendas }, (_, n): VendaVendas => {
    const lines = Array.from({ length: rnd.int(1, 3) }, () => {
      const line = rnd.int(1, 90_000);
      return { id: rnd.uuid(), item_id: cadastro.produtos[0]!.id, description: 'Item de Vendas SINTETICO', line_cents: line, allocated_cents: rnd.chance(0.5) ? rnd.int(0, line) : 0 };
    });
    return { id: rnd.uuid(), number: 10_000 + n, party_id: cadastro.cliente, salesperson_id: null, issue_date: `2026-12-${String(rnd.int(1, 19)).padStart(2, '0')}`, origin: 'manual', owner_id: 'u-dono', lines };
  });
  const espelhos = caixa.filter((sale) => sale.deleted_at === null).slice(0, 40).map((sale, n) => espelhoDe(scope, sale, { id: rnd.uuid(), number: 90_000 + n, party: cadastro.cliente, item: cadastro.produtos[0]!.id }));
  return { caixa, vendas: [...vendas, ...espelhos] };
}

/** As linhas que o relatório conta no período: caixa concluído e não apagado, e Vendas sem os espelhos. */
export function linhasContadas(data: { caixa: readonly VendaCaixa[]; vendas: readonly VendaVendas[] }, period: { from: string; to: string }): Array<{ venda: string; item: string; dia: string; canal: 'pdv' | 'vendas'; cents: number; milli: number }> {
  const inside = (date: string) => date >= period.from && date <= period.to;
  return [
    ...data.caixa.filter((sale) => sale.status === 'concluida' && !sale.deleted_at && inside(sale.business_date)).flatMap((sale) => {
      const values = valoresDasLinhas(sale);
      return sale.lines.map((line, index) => ({ venda: sale.id, item: line.product_id, dia: sale.business_date, canal: 'pdv' as const, cents: values[index]!, milli: Math.round(Number(line.quantity) * 1000) }));
    }),
    ...data.vendas.filter((doc) => doc.origin !== 'pdv' && inside(doc.issue_date)).flatMap((doc) => doc.lines.map((line) => ({
      venda: doc.id, item: line.item_id, dia: doc.issue_date, canal: 'vendas' as const, cents: line.line_cents - line.allocated_cents, milli: 1_000 }))),
  ];
}

export const nomeDaVariacao = (product: string, attributes: Record<string, unknown>): string => variantDisplayName(product, attributes);