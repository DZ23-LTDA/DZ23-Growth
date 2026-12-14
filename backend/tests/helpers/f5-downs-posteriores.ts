import { existsSync, readFileSync } from 'node:fs';

import type { Client } from 'pg';

/*
 * Junção F5 onda 2: o down/ de uma migração da F5 só roda depois do down/ das migrações SEGUINTES que dependem dela (ordem
 * inversa, como no runbook). Os testes de ciclo das ondas 0 e 1 (up → down → up numa transação desfeita no fim) chamam
 * esta função logo depois do BEGIN: ela esvazia, só dentro da transação, o que cada down/ posterior recusaria (o dono da
 * tabela desliga o gatilho de só-inserção) e roda esses downs. Tudo volta no ROLLBACK do teste.
 *
 *   000200 (razão v2, B1)          ← 000550 (transferências, B4: FK para depósito, lote e empresa; colunas no bloqueio),
 *                                    000520 (alertas de validade, B3: FK para o lote e o gatilho de só-inserção da B1),
 *                                    000500 (recebimentos, C2: FK para depósito e lote) e 000370 (subtransação do razão, B2)
 *   000300 (PDV em centavos, D1)   ← 000450 (cobranças no cartão, D4: FK para venda, turno e terminal) e
 *                                    000380 (evento estorno_venda, D2: CHECKs de pos_shift_events)
 *   000350 (ordens de serviço, E1) ← 000400 (agenda, E2: FK do agendamento para a OS)
 *   000250 (compras, C1)           ← 000500 (recebimentos, C2: FK do recebimento para o pedido e a linha do pedido)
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

const LATER_DOWNS: Record<'000200' | '000250' | '000300' | '000350', readonly LaterDown[]> = {
  '000200': [TRANSFERS, EXPIRY_ALERTS, RECEIPTS, LEDGER_SUBTRANSACTION],
  '000250': [RECEIPTS],
  '000300': [TEF, REFUND_EVENT],
  '000350': [AGENDA],
};

async function applied(admin: Client, later: LaterDown): Promise<boolean> {
  if (later === REFUND_EVENT) {
    return (await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_catalog.pg_constraint WHERE conrelid = 'public.pos_shift_events'::regclass AND conname = 'pos_shift_events_refund_check'",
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
