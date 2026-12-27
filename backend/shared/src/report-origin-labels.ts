/**
 * FIX-J2 (J2-D5): "De onde vem" de uma métrica, em nome de área do sistema. O catálogo guarda a origem técnica (tabelas e colunas, para quem
 * integra pela API); quem lê o relatório vê só a área. Tabela nova numa métrica sem área aqui reprova
 * `backend/tests/fix-j2-textos-dos-relatorios.test.ts`.
 */
const AREAS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['Vendas', ['sales_documents', 'sales_document_items']],
  ['Comissões', ['commission_entries']],
  ['Contratos', ['sales_contracts', 'sales_contract_items', 'sales_contract_adjustments', 'sales_contract_billings']],
  ['Ordens de serviço', ['service_orders']],
  ['Caixa (PDV)', ['pos_sales', 'pos_sale_items', 'pos_cash_registers']],
  ['Contas a receber e a pagar', ['fin_documents', 'fin_installments', 'fin_settlements', 'fin_allocations']],
  ['Lançamentos do financeiro', ['fin_ledger_entries']],
  ['Contas bancárias', ['fin_bank_accounts']],
  ['Categorias e modelos de DRE', ['fin_categories', 'fin_dre_layouts', 'fin_dre_lines']],
  ['Notas fiscais', ['fiscal_documents', 'fiscal_document_origins']],
  ['Conta do preço e dos impostos', ['fiscal_price_compositions', 'fiscal_price_composition_lines', 'fiscal_tax_calculations']],
  ['Estoque', ['inventory_stock_movements', 'inventory_item_stock', 'inventory_locations', 'inventory_lots']],
  ['Compras', ['purchase_orders', 'purchase_order_lines', 'purchase_receipts', 'purchase_receipt_lines', 'purchase_returns', 'purchase_return_lines']],
  ['Produtos e serviços', ['catalog_items', 'catalog_item_variants']],
  ['Clientes e fornecedores', ['parties', 'party_contacts']],
  ['Funil de vendas', ['crm_opportunities', 'crm_stages']],
  ['Atendimento', ['inbox_contacts', 'inbox_conversations']],
  ['Tarefas, agenda e outros cadastros', ['workspace_records']],
];
const AREA_BY_TABLE: ReadonlyMap<string, string> = new Map(AREAS.flatMap(([area, tables]) => tables.map((table) => [table, area] as const)));

export function originAreaOf(table: string): string | undefined {
  return AREA_BY_TABLE.get(table);
}

/** As áreas das tabelas, sem repetir: "Vendas, Caixa (PDV) e Estoque". Tabela sem área vira um nome genérico, nunca o nome técnico. */
export function originAreasText(tables: readonly string[]): string {
  const areas = [...new Set(tables.map((table) => originAreaOf(table) ?? 'Outros registros da empresa'))];
  return areas.length < 2 ? areas.join('') : `${areas.slice(0, -1).join(', ')} e ${areas.at(-1)}`;
}