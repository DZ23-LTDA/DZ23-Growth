import { existsSync, readFileSync } from 'node:fs';

import type { Client } from 'pg';

/*
 * Junção F5 onda 2: o down/ de uma migração da F5 só roda depois do down/ das migrações SEGUINTES que dependem dela (ordem
 * inversa, como no runbook). Os testes de ciclo das ondas 0 e 1 (up → down → up numa transação desfeita no fim) chamam
 * esta função logo depois do BEGIN: ela esvazia, só dentro da transação, o que cada down/ posterior recusaria (o dono da
 * tabela desliga o gatilho de só-inserção) e roda esses downs. Tudo volta no ROLLBACK do teste.
 *
 *   000200 (razão v2, B1)          ← 000700 (entrada por XML, C3: recebimento em modo XML), 000650 (ficha técnica e produção,
 *                                    B6: FK para o depósito), 000600 (inventário, B5: FK para depósito e lote),
 *                                    000550 (transferências, B4: FK para depósito, lote e empresa; colunas no bloqueio),
 *                                    000520 (alertas de validade, B3: FK para o lote e o gatilho de só-inserção da B1),
 *                                    000500 (recebimentos, C2: FK para depósito e lote) e 000370 (subtransação do razão, B2)
 *   000300 (PDV em centavos, D1)   ← 000750 (venda do PDV v2, D3: FK do terminal da venda), 000450 (cobranças no cartão, D4:
 *                                    FK para venda, turno e terminal) e 000380 (evento estorno_venda, D2: CHECKs de pos_shift_events)
 *   000350 (ordens de serviço, E1) ← 000850 (execução da OS, E3: FK da peça e do apontamento para a OS e o item) e 000400 (agenda,
 *                                    E2: FK do agendamento para a OS)
 *   000250 (compras, C1)           ← 000700 (entrada por XML, C3) e 000500 (recebimentos, C2: FK do recebimento para o pedido e
 *                                    a linha do pedido)
 *   000500 (recebimentos, C2)      ← 000800 (conta a pagar e último custo, C4: FK do alerta de custo para o recebimento) e 000700
 *                                    (entrada por XML, C3: FK do recebimento, coluna xml_item_number e o CHECK do produto)
 *   000200 e 000250 também ← 000800 (pela 000500)
 *   000500 (recebimentos, C2)      ← 000900 (devolução de compra, C5: FK da devolução e da linha); 000200 e 000250 também (pela 000500)
 *   000300 (PDV em centavos, D1)   ← 001000 (venda offline, D6: FK do aparelho e da venda offline para o terminal)
 *   000450 (cobranças no cartão, D4) ← 001000 (venda offline, D6: o CHECK do corpo offline usa dz23_private.f5_contains_card_number)
 *   000350 (ordens de serviço, E1) ← 001050 (venda de origem OS, E4: FK da venda para a OS)
 *   000850 (execução da OS, E3)    ← 001050 (venda de origem OS, E4: 'bill' no CHECK de operation da chave de repetição da OS)
 *   000300 (PDV em centavos, D1)   ← 001200 (corte do legado, L1: troca os gatilhos de dinheiro da D1 pelos que recusam a coluna
 *                                    antiga e põe terminal_id NOT NULL sem o gatilho de preenchimento). É a mais nova: sai primeiro.
 *                                    O down/ do corte não recusa por dado. Os downs da B1 (000200) e da C1 (000250) rodam com o
 *                                    corte aplicado (sem dependência de estrutura; f5-razao-de-estoque-v2 e f5-compras provam).
 *   000500 (recebimentos, C2)      ← 001500 (FIX-O10B, M-03: a decisão "é outra compra" aponta FK para o recebimento); 000200 e 000250
 *                                    também (pela 000500). É a mais nova: sai primeiro.
 *   000200 e 000300                ← 001400 (FIX-O10A, M-01: gatilho do depósito padrão do terminal em pos_terminals e gatilho da
 *                                    unidade do depósito em inventory_locations). É a mais nova das duas listas: sai primeiro.
 *   000500 (recebimentos, C2)      ← 001600 (FIX-O11A, REQ-F5-011: gatilho do caminho inverso em purchase_receipts e leitura da
 *                                    001500 em tempo de execução). Sai ANTES da 001500 (runbook); 000200 e 000250 também (pela 000500).
 *                                    O down/ não recusa por dado.
 *   000300 e 000450 (pela 001000)  ← 001800 (FIX-O11D, REQ-F5-121: troca o gatilho de guarda da venda offline da 001000 e põe
 *                                    política em pos_sales). É a mais nova: sai primeiro. O down/ não recusa por dado.
 *   000500 (recebimentos, C2)      ← 001900 (FIX-O13A, R2-M-01: gatilho da nota que entrou por XML em purchase_receipts; a função lê
 *                                    purchase_xml_entries da 000700 e as decisões da 001500). Sai ANTES da 001600, 001500, 000700 e
 *                                    000500 (runbook); 000200 e 000250 também (pela 000500). O down/ não recusa por dado.
 *   000300 e 000450 (pela 001800)  ← 002000 (FIX-O13C, H-01: CREATE OR REPLACE das duas funções da LGPD do PDV da 001800). Sai ANTES
 *                                    da 001800 (volta o texto da 001800; o down/ da 001800 depois apaga as funções). O down/ não
 *                                    recusa por dado.
 *   000500 (recebimentos, C2)      ← 20261222000870 (FIX-CUSTO-2027, F6: FK dos impostos da linha para o recebimento e a linha; colunas e
 *                                    CHECK na devolução). É a mais nova: sai primeiro; 000200 e 000250 também (pela 000500). O down/
 *                                    recusa com compra de nota de 2027 gravada: o dado sai antes, só na transação do teste.
 *   000350 (ordens de serviço, E1) ← 20261228000100 (R27-A3: a composição de preço aponta FK para a OS). É a mais nova da lista da 000350: sai primeiro.
 */
const scriptsDir = new URL('../../api/src/database/migration/scripts/', import.meta.url);

function readDown(name: string): string {
  const url = new URL(`down/${name}`, scriptsDir);
  if (!existsSync(url)) throw new Error(`down/ ausente: ${url.pathname}`);
  return readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
}

type LaterDown = { migration: string; table: string; prepare: readonly string[] };

const TEF: LaterDown = {
  migration: '20261213000450_f5_transacoes_cartao.sql',
  table: 'public.pos_card_transactions',
  prepare: ['ALTER TABLE public.pos_card_transactions DISABLE TRIGGER USER', 'DELETE FROM public.pos_card_transactions'],
};
const REFUND_EVENT: LaterDown = {
  migration: '20261213000380_f5_pdv_evento_estorno.sql',
  table: 'public.pos_shift_events',
  prepare: ['ALTER TABLE public.pos_shift_events DISABLE TRIGGER USER', "DELETE FROM public.pos_shift_events WHERE event_type = 'estorno_venda'"],
};
const AGENDA: LaterDown = {
  migration: '20261213000400_f5_agenda.sql',
  table: 'public.appointments',
  prepare: [
    ...['appointment_requests', 'professional_time_off', 'professional_working_hours', 'appointments'].map((table) => `ALTER TABLE public.${table} DISABLE TRIGGER USER`),
    'TRUNCATE public.appointment_requests, public.professional_time_off, public.professional_working_hours, public.appointments',
  ],
};
const LEDGER_SUBTRANSACTION: LaterDown = { migration: '20261213000370_f5_razao_subtransacao.sql', table: 'public.inventory_stock_movements', prepare: [] };
// F5-C2: o down/ dos recebimentos recusa com dado; os gatilhos de guarda recusam apagar item e divergência de recebimento
// confirmado. Nesta transação (desfeita no fim) os gatilhos saem e o dado sai antes do down/ (que apaga as tabelas).
const RECEIPTS: LaterDown = {
  migration: '20261213000500_f5_recebimentos.sql',
  table: 'public.purchase_receipts',
  prepare: [
    ...['purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts'].map((table) => `ALTER TABLE public.${table} DISABLE TRIGGER USER`),
    'DELETE FROM public.purchase_receipt_divergences', 'DELETE FROM public.purchase_receipt_lines', 'DELETE FROM public.purchase_receipts',
  ],
};

// F5-B3 (junção O3): a 000520 aponta FK para o lote e usa o gatilho de só-inserção da B1 (inventory_reject_mutation).
const EXPIRY_ALERTS: LaterDown = {
  migration: '20261213000520_f5_alertas_validade.sql',
  table: 'public.inventory_lot_expiry_alerts',
  prepare: ['ALTER TABLE public.inventory_lot_expiry_alerts DISABLE TRIGGER trg_inventory_lot_expiry_alerts_append_only', 'DELETE FROM public.inventory_lot_expiry_alerts'],
};
// F5-B4 (junção O3): a 000550 aponta FK para depósito, lote e empresa e acrescenta a chave ao bloqueio da B1. O down/ recusa
// com transferência ou bloqueio com chave gravados: nesta transação (desfeita no fim) o dado sai antes (RLS forçado sem
// política do migrador nas tabelas da transferência: NO FORCE só nesta transação).
const TRANSFERS: LaterDown = {
  migration: '20261213000550_f5_transferencias.sql',
  table: 'public.inventory_transfers',
  prepare: [
    ...['inventory_transfer_items', 'inventory_transfers'].flatMap((table) => [`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`, `ALTER TABLE public.${table} DISABLE TRIGGER USER`]),
    'ALTER TABLE public.inventory_blocks DISABLE TRIGGER USER',
    'DELETE FROM public.inventory_transfer_items', 'DELETE FROM public.inventory_transfers',
    'DELETE FROM public.inventory_blocks WHERE idempotency_key IS NOT NULL OR request_sha256 IS NOT NULL',
  ],
};

// F5-B5 (junção O4): a 000600 aponta FK para depósito e lote (inventory_counts → inventory_locations; inventory_count_items →
// inventory_lots). O down/ recusa com inventário gravado; os gatilhos recusam apagar: nesta transação (desfeita no fim) o
// dado sai antes (a política *_migrator USING true deixa o migrador apagar todas as empresas).
const COUNTS: LaterDown = {
  migration: '20261213000600_f5_inventario.sql',
  table: 'public.inventory_counts',
  prepare: [
    ...['inventory_count_items', 'inventory_counts'].map((table) => `ALTER TABLE public.${table} DISABLE TRIGGER USER`),
    'DELETE FROM public.inventory_count_items', 'DELETE FROM public.inventory_counts',
  ],
};
// F5-B6 (junção O4): a 000650 aponta FK para o depósito (B1) e para o catálogo. O down/ recusa com ficha ou ordem gravadas:
// nesta transação (desfeita no fim) o dado sai antes (os gatilhos de guarda recusam apagar; a política *_migrator mostra todas
// as linhas).
const PRODUCTION: LaterDown = {
  migration: '20261213000650_f5_ficha_tecnica_producao.sql',
  table: 'public.production_orders',
  prepare: [
    ...['production_order_items', 'production_orders', 'inventory_bom_items', 'inventory_bills_of_materials'].map((table) => `ALTER TABLE public.${table} DISABLE TRIGGER USER`),
    'DELETE FROM public.production_order_items', 'DELETE FROM public.production_orders', 'DELETE FROM public.inventory_bom_items',
    'DELETE FROM public.inventory_bills_of_materials',
  ],
};
// F5-C3 (junção O4): o down/ da entrada por XML recusa com entrada por XML, vínculo salvo ou recebimento de origem xml; os
// gatilhos de só inserção recusam apagar entrada e vínculo. Nesta transação (desfeita no fim) os gatilhos saem e o dado sai
// antes do down/ (as linhas 'importacao_produtos' saem com a tabela).
const XML_ENTRY: LaterDown = {
  migration: '20261213000700_f5_entrada_por_xml.sql',
  table: 'public.purchase_xml_entries',
  prepare: [
    ...['purchase_xml_entries', 'purchase_supplier_product_links', 'purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts']
      .map((table) => `ALTER TABLE public.${table} DISABLE TRIGGER USER`),
    'DELETE FROM public.purchase_xml_entries', 'DELETE FROM public.purchase_supplier_product_links',
    "DELETE FROM public.purchase_receipt_divergences AS d USING public.purchase_receipts AS r WHERE d.receipt_id = r.id AND r.source = 'xml'",
    "DELETE FROM public.purchase_receipt_lines AS l USING public.purchase_receipts AS r WHERE l.receipt_id = r.id AND r.source = 'xml'",
    "DELETE FROM public.purchase_receipts WHERE source = 'xml'",
  ],
};
// F5-D3 (junção O4): a 000750 aponta FK de pos_sales para o terminal (000300, D1) e recusa o down com venda v2 gravada. Nesta
// transação (desfeita no fim) as marcas da venda v2 saem antes (RLS forçado: NO FORCE só nesta transação).
const SALE_V2: LaterDown = {
  migration: '20261213000750_f5_pdv_fingerprint.sql',
  table: 'public.pos_sales',
  prepare: [
    'ALTER TABLE public.pos_finalize_idempotency NO FORCE ROW LEVEL SECURITY', 'ALTER TABLE public.pos_sale_items NO FORCE ROW LEVEL SECURITY',
    'UPDATE public.pos_finalize_idempotency SET fingerprint = NULL WHERE fingerprint IS NOT NULL',
    'UPDATE public.pos_sale_items SET price_divergence_cents = NULL, stock_pending = false, lot_id = NULL WHERE price_divergence_cents IS NOT NULL OR stock_pending OR lot_id IS NOT NULL',
  ],
};

// F5-C4 (junção O5): a 000800 aponta FK do alerta de custo para o recebimento (000500) e acrescenta o último custo ao catálogo. O
// down/ recusa com conta 'compra', alerta ou último custo gravado: nesta transação (desfeita no fim) o alerta e o último custo
// saem antes (as contas 'compra' só nascem com a porta da C4 ligada; se houver, o down recusa e diz por quê).
const PAYABLES: LaterDown = {
  migration: '20261213000800_f5_compra_a_pagar_e_custo.sql',
  table: 'public.purchase_cost_alerts',
  prepare: [
    'ALTER TABLE public.purchase_cost_alerts DISABLE TRIGGER USER', 'DELETE FROM public.purchase_cost_alerts',
    'ALTER TABLE public.catalog_items DISABLE TRIGGER trg_catalog_items_last_purchase_guard',
    'UPDATE public.catalog_items SET last_purchase_cost_cents = NULL, last_purchase_at = NULL, last_purchase_receipt_id = NULL WHERE last_purchase_receipt_id IS NOT NULL',
  ],
};
// F5-E3 (junção O5): a 000850 aponta FK para a OS e o item (000350) e troca o CHECK de operation da chave de repetição da OS.
// O down/ recusa com dado: nesta transação (desfeita no fim) os gatilhos saem e o dado sai antes (a política *_migrator mostra
// todas as linhas).
const OS_EXECUTION: LaterDown = {
  migration: '20261213000850_f5_os_pecas_mao_de_obra.sql',
  table: 'public.service_order_labor_entries',
  prepare: [
    ...['service_order_part_movements', 'service_order_labor_entries', 'service_order_requests'].map((table) => `ALTER TABLE public.${table} DISABLE TRIGGER USER`),
    'DELETE FROM public.service_order_part_movements', 'DELETE FROM public.service_order_labor_entries',
    "DELETE FROM public.service_order_requests WHERE operation IN ('schedule', 'labor_start', 'labor_stop', 'labor_manual', 'labor_cancel', 'part_return')",
  ],
};

// F5-C5 (junção O6): a 000900 aponta FK para o recebimento e a linha (000500), o depósito e o lote (000200) e os títulos. O down/
// recusa com devolução gravada; os gatilhos recusam apagar. Nesta transação (desfeita no fim) os gatilhos saem e o dado sai antes.
const RETURNS: LaterDown = {
  migration: '20261213000900_f5_devolucao_compra.sql',
  table: 'public.purchase_returns',
  prepare: [
    ...['purchase_return_lines', 'purchase_returns'].map((table) => `ALTER TABLE public.${table} DISABLE TRIGGER USER`),
    'DELETE FROM public.purchase_return_lines', 'DELETE FROM public.purchase_returns',
  ],
};
// F5-D6 (junção O6): a 001000 aponta FK do aparelho e da venda offline para o terminal (000300) e acrescenta pos_sales.sold_at. O
// down/ recusa com aparelho, venda offline ou sold_at gravados; os gatilhos recusam apagar. Nesta transação (desfeita no fim) os
// gatilhos saem e o dado sai antes (pos_sales tem FORCE com política sem o migrador: NO FORCE só nesta transação).
const POS_OFFLINE: LaterDown = {
  migration: '20261213001000_f5_sincronizacao_offline.sql',
  table: 'public.pos_devices',
  prepare: [
    ...['pos_offline_sales', 'pos_devices', 'pos_sales'].flatMap((table) => [`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`, `ALTER TABLE public.${table} DISABLE TRIGGER USER`]),
    'DELETE FROM public.pos_offline_sales', 'DELETE FROM public.pos_devices', 'UPDATE public.pos_sales SET sold_at = NULL WHERE sold_at IS NOT NULL',
  ],
};
// F5-E4 (junção O6): a 001050 aponta FK da venda para a OS (000350) e acrescenta 'bill' ao CHECK de operation da chave de repetição
// da OS (000850). O down/ recusa com venda de OS ou chave de faturar: nesta transação (desfeita no fim) a venda perde a ligação
// (origem manual) e a chave sai antes.
const OS_BILLING: LaterDown = {
  migration: '20261213001050_f5_venda_origem_os.sql',
  table: 'public.sales_documents',
  prepare: [
    ...['sales_documents', 'service_order_requests'].map((table) => `ALTER TABLE public.${table} DISABLE TRIGGER USER`),
    "UPDATE public.sales_documents SET origin = 'manual', service_order_id = NULL WHERE service_order_id IS NOT NULL OR origin = 'ordem_servico'",
    "DELETE FROM public.service_order_requests WHERE operation = 'bill'",
  ],
};
// F5-L1 (junção O9): o corte do legado (001200) mexe na D1 (gatilhos de dinheiro e terminal_id NOT NULL).
const CUT: LaterDown = { migration: '20261213001200_f5_corte_legado.sql', table: 'public.pos_cash_registers', prepare: [] };
// FIX-O10A (M-01): a 001400 põe gatilho em pos_terminals (000300) e em inventory_locations (000200); o down/ não recusa por dado.
const TERMINAL_LOCATION_UNIT: LaterDown = { migration: '20261213001400_f5_terminal_deposito_da_unidade.sql', table: 'public.pos_terminals', prepare: [] };
// FIX-O10B (M-03): a 001500 aponta FK para o recebimento (000500) e para a nota recebida, e põe gatilhos em purchase_xml_entries e
// fiscal_received_documents. O down/ recusa com decisão gravada; o gatilho de só-inserção recusa apagar: o dado sai antes.
const NOTE_RECEIPT_DISMISSALS: LaterDown = {
  migration: '20261213001500_f5_nota_x_recebimento_manual.sql',
  table: 'public.purchase_note_receipt_dismissals',
  prepare: ['ALTER TABLE public.purchase_note_receipt_dismissals DISABLE TRIGGER USER', 'DELETE FROM public.purchase_note_receipt_dismissals'],
};
// FIX-O11A (REQ-F5-011): a 001600 põe o gatilho do caminho inverso em purchase_receipts (000500); o down/ não recusa por dado.
const OPEN_NOTE_PAYABLE_GUARD: LaterDown = { migration: '20261213001600_f5_conta_da_nota_x_recebimento_manual.sql', table: 'public.purchase_receipts', prepare: [] };
// FIX-O11D (REQ-F5-121): a 001800 troca o gatilho de guarda da venda offline (001000) e põe política em pos_sales (000300); o down/
// volta o gatilho ao texto da 001000 e não recusa por dado.
const LGPD_POS: LaterDown = { migration: '20261213001800_f5_lgpd_pdv_os.sql', table: 'public.pos_offline_sales', prepare: [] };
// FIX-O13A (R2-M-01): a 001900 põe o gatilho da nota que entrou por XML em purchase_receipts (000500); o down/ não recusa por dado.
const NOTE_ENTERED_BY_XML_GUARD: LaterDown = { migration: '20261213001900_f5_nota_xml_x_recebimento_em_conferencia.sql', table: 'public.purchase_receipts', prepare: [] };
// FIX-O13C (H-01): a 002000 troca (CREATE OR REPLACE) as duas funções da LGPD do PDV da 001800; o down/ volta o texto da 001800.
const LGPD_POS_CLIENT: LaterDown = { migration: '20261213002000_f5_lgpd_pdv_cliente_texto.sql', table: 'public.pos_offline_sales', prepare: [] };
// R27-A3: a 20261228000100 aponta FK da composição de preço para a OS (000350). O down/ recusa com composição, escolha, tributo por
// fora ou total a pagar gravados: nesta transação (desfeita no fim) os gatilhos saem e o dado sai antes.
const PRICE_COMPOSITION: LaterDown = {
  migration: '20261228000100_r27_preco_e_tributos.sql',
  table: 'public.fiscal_price_compositions',
  prepare: [
    ...['fiscal_price_composition_lines', 'fiscal_price_compositions', 'sales_documents', 'sales_contracts', 'price_lists', 'fiscal_documents'].map((table) => `ALTER TABLE public.${table} DISABLE TRIGGER USER`),
    'DELETE FROM public.fiscal_price_composition_lines', 'DELETE FROM public.fiscal_price_compositions WHERE version > 1', 'DELETE FROM public.fiscal_price_compositions',
    "UPDATE public.sales_documents SET total = total - taxes_on_top_cents::numeric * 0.01, taxes_on_top_cents = 0, price_tax_mode = 'inclui' WHERE taxes_on_top_cents <> 0 OR price_tax_mode <> 'inclui'",
    "UPDATE public.sales_contracts SET price_tax_mode = 'inclui' WHERE price_tax_mode <> 'inclui'", 'UPDATE public.price_lists SET price_tax_mode = NULL WHERE price_tax_mode IS NOT NULL',
    "UPDATE public.sales_settings SET price_tax_mode = 'inclui', commission_tax_base = 'combinado' WHERE price_tax_mode <> 'inclui' OR commission_tax_base <> 'combinado'",
    'UPDATE public.fiscal_documents SET payable_cents = NULL, expected_net_cents = document_cents - withheld_cents WHERE payable_cents IS NOT NULL',
    ...['sales_documents', 'sales_contracts', 'price_lists', 'fiscal_documents'].map((table) => `ALTER TABLE public.${table} ENABLE TRIGGER USER`),
  ],
};
// FIX-CUSTO-2027 (F6): impostos da linha, valor devido da nota (FORCE RLS sem política do migrador: NO FORCE só nesta transação) e a parte
// da conta na devolução.
const PURCHASE_COST_2027: LaterDown = {
  migration: '20261222000870_f6_custo_compra_2027.sql',
  table: 'public.purchase_receipt_line_reform_taxes',
  prepare: [
    'DELETE FROM public.purchase_receipt_line_reform_taxes',
    'ALTER TABLE public.fiscal_received_documents NO FORCE ROW LEVEL SECURITY', 'ALTER TABLE public.fiscal_received_documents DISABLE TRIGGER USER',
    'UPDATE public.fiscal_received_documents SET amount_due_source = NULL, amount_due_cents = NULL WHERE amount_due_source IS NOT NULL',
    'ALTER TABLE public.fiscal_received_documents ENABLE TRIGGER USER', 'ALTER TABLE public.fiscal_received_documents FORCE ROW LEVEL SECURITY',
    ...['purchase_return_lines', 'purchase_returns'].map((table) => `ALTER TABLE public.${table} DISABLE TRIGGER USER`),
    'UPDATE public.purchase_returns SET payable_value_cents = NULL, value_cents = payable_value_cents WHERE payable_value_cents IS NOT NULL',
    'UPDATE public.purchase_return_lines SET payable_value_cents = NULL WHERE payable_value_cents IS NOT NULL',
    ...['purchase_return_lines', 'purchase_returns'].map((table) => `ALTER TABLE public.${table} ENABLE TRIGGER USER`),
  ],
};
// Ordem inversa do número dentro de cada lista (o down/ da mais nova primeiro).
/** FIX-F6-RISCO: o dia gravado na venda do caixa (20261222000898) põe coluna NOT NULL e gatilho em pos_sales: sai antes de tudo do PDV. */
const POS_BUSINESS_DATE: LaterDown = {
  migration: '20261222000898_f6_dia_da_venda_do_caixa.sql',
  table: 'public.pos_sales',
  // O down recusa se há dia gravado num fuso anterior (testes que trocam o fuso da empresa); aqui a transação é desfeita.
  prepare: [
    'ALTER TABLE public.pos_sales DISABLE TRIGGER trg_pos_sales_business_date',
    `UPDATE public.pos_sales AS s SET business_date = (s.created_at AT TIME ZONE COALESCE((SELECT c.timezone FROM public.companies AS c
       WHERE c.tenant_id = s.tenant_id AND c.id::text = s.company_id), 'America/Sao_Paulo'))::date`,
    'ALTER TABLE public.pos_sales ENABLE TRIGGER trg_pos_sales_business_date',
  ],
};

const LATER_DOWNS: Record<'000200' | '000250' | '000300' | '000350' | '000450' | '000500' | '000850', readonly LaterDown[]> = {
  '000200': [PURCHASE_COST_2027, NOTE_ENTERED_BY_XML_GUARD, OPEN_NOTE_PAYABLE_GUARD, NOTE_RECEIPT_DISMISSALS, TERMINAL_LOCATION_UNIT, RETURNS, PAYABLES, XML_ENTRY, PRODUCTION, COUNTS, TRANSFERS, EXPIRY_ALERTS, RECEIPTS, LEDGER_SUBTRANSACTION],
  '000250': [PURCHASE_COST_2027, NOTE_ENTERED_BY_XML_GUARD, OPEN_NOTE_PAYABLE_GUARD, NOTE_RECEIPT_DISMISSALS, RETURNS, PAYABLES, XML_ENTRY, RECEIPTS],
  '000300': [POS_BUSINESS_DATE, LGPD_POS_CLIENT, LGPD_POS, TERMINAL_LOCATION_UNIT, CUT, POS_OFFLINE, SALE_V2, TEF, REFUND_EVENT],
  '000350': [PRICE_COMPOSITION, OS_BILLING, OS_EXECUTION, AGENDA],
  '000450': [LGPD_POS_CLIENT, LGPD_POS, POS_OFFLINE],
  '000500': [PURCHASE_COST_2027, NOTE_ENTERED_BY_XML_GUARD, OPEN_NOTE_PAYABLE_GUARD, NOTE_RECEIPT_DISMISSALS, RETURNS, PAYABLES, XML_ENTRY],
  '000850': [OS_BILLING],
};

async function applied(admin: Client, later: LaterDown): Promise<boolean> {
  if (later === SALE_V2) {
    // pos_sales existe desde a baseline: o que diz se a 000750 está aplicada é a coluna da impressão digital.
    return (await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'pos_finalize_idempotency' AND column_name = 'fingerprint'",
    )).rows[0]!.n === 1;
  }
  if (later === REFUND_EVENT) {
    return (await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_catalog.pg_constraint WHERE conrelid = 'public.pos_shift_events'::regclass AND conname = 'pos_shift_events_refund_check'",
    )).rows[0]!.n === 1;
  }
  if (later === OS_BILLING) {
    // sales_documents existe desde a F2: o que diz se a 001050 está aplicada é a coluna da OS.
    return (await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sales_documents' AND column_name = 'service_order_id'",
    )).rows[0]!.n === 1;
  }
  if (later === CUT) {
    // pos_cash_registers existe desde a baseline: o que diz se a 001200 está aplicada é o gatilho que deixa a coluna antiga só leitura.
    return (await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_catalog.pg_trigger WHERE tgname = 'trg_pos_cash_registers_money_readonly' AND NOT tgisinternal",
    )).rows[0]!.n === 1;
  }
  if (later === TERMINAL_LOCATION_UNIT) {
    // pos_terminals existe desde a 000300: o que diz se a 001400 está aplicada é o gatilho do depósito padrão.
    return (await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_catalog.pg_trigger WHERE tgname = 'trg_pos_terminals_location_unit' AND NOT tgisinternal",
    )).rows[0]!.n === 1;
  }
  if (later === OPEN_NOTE_PAYABLE_GUARD) {
    // purchase_receipts existe desde a 000500: o que diz se a 001600 está aplicada é o gatilho do caminho inverso.
    return (await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_catalog.pg_trigger WHERE tgname = 'trg_purchase_receipts_a_open_note_payable' AND NOT tgisinternal",
    )).rows[0]!.n === 1;
  }
  if (later === LGPD_POS) {
    // pos_offline_sales existe desde a 001000: o que diz se a 001800 está aplicada é a função de anonimização do PDV.
    return (await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace WHERE n.nspname = 'dz23_private' AND p.proname = 'f5_anonymize_party_pos'",
    )).rows[0]!.n === 1;
  }
  if (later === NOTE_ENTERED_BY_XML_GUARD) {
    // purchase_receipts existe desde a 000500: o que diz se a 001900 está aplicada é o gatilho da nota que entrou por XML.
    return (await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_catalog.pg_trigger WHERE tgname = 'trg_purchase_receipts_a_note_entered_by_xml' AND NOT tgisinternal",
    )).rows[0]!.n === 1;
  }
  if (later === LGPD_POS_CLIENT) {
    // As funções existem desde a 001800: o que diz se a 002000 está aplicada é o texto que casa por lower(btrim(client_id)).
    return (await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace WHERE n.nspname = 'dz23_private' AND p.proname IN ('f5_privacy_pos_consumer_texts', 'f5_anonymize_party_pos') AND pg_catalog.strpos(p.prosrc, 'pg_catalog.lower(pg_catalog.btrim(s.client_id))') > 0",
    )).rows[0]!.n === 2;
  }
  if (later === POS_BUSINESS_DATE) {
    return (await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'pos_sales' AND column_name = 'business_date'",
    )).rows[0]!.n === 1;
  }
  if (later === LEDGER_SUBTRANSACTION) {
    return (await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'inventory_stock_movements' AND column_name = 'ledger_xact_id'",
    )).rows[0]!.n === 1;
  }
  return (await admin.query<{ t: string | null }>('SELECT pg_catalog.to_regclass($1)::text AS t', [later.table])).rows[0]!.t !== null;
}

/**
 * Roda (dentro da transação ABERTA de quem chama) os downs posteriores aplicados que dependem de `earlier`, na ordem
 * inversa. Devolve os nomes das migrações desfeitas (o teste pode conferir que a junção as encontrou).
 */
export async function undoLaterF5Migrations(admin: Client, earlier: keyof typeof LATER_DOWNS): Promise<string[]> {
  const undone: string[] = [];
  for (const later of LATER_DOWNS[earlier]) {
    if (!(await applied(admin, later))) continue;
    for (const statement of later.prepare) await admin.query(statement);
    await admin.query(readDown(later.migration));
    undone.push(later.migration);
  }
  return undone;
}
