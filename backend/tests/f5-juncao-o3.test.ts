import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

import { ROUTE_ACCESS_FRAGMENTS } from '../api/src/access-control/route-inventory/index.js';
import { auditAreasFor } from '../api/src/audit-trail/audit-visibility.js';
import { PROVIDER_HEALTH_FACTORIES } from '../api/src/integrations/health/index.js';
import { OPERATIONS_JOBS, operationsWorkerHealthEntry } from '../api/src/scheduler/operations-jobs.js';
import { reportsWorkerHealthEntry } from '../api/src/scheduler/reports-jobs.js';
import { buildTestApp } from './helpers/app.js';
import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * Junção da onda 3 da F5 (B3 lotes/validade/worker, B4 reserva/bloqueio/transferência, B8 Vendas → estoque, C2
 * recebimento de compra), sem banco:
 *   - os três fragmentos de acesso novos (f5-recebimentos, f5-lotes, f5-reservas-transferencias) no fim de
 *     ROUTE_ACCESS_FRAGMENTS, e o app de teste (app.ts real) registra as rotas;
 *   - a trilha dos recursos novos cai na área certa;
 *   - worker de operações: as cinco rotinas (com `reservas-expiradas` da B4), o script `worker:operacoes` e o cartão de saúde
 *     `rotinas-operacoes` por último;
 *   - a venda de Vendas usa o adaptador REAL ligado à porta Postgres de reservas (e o contrato recorrente segue sem estoque);
 *   - os downs da onda 3 (000500, 000520, 000550) usam a guarda do FIX-F5-O2 (marcador da transação, sem relógio);
 *   - ADR-0007 com R-F5-12/R-F5-13.
 * Os escritores do razão (exceção R-F5-12) são vigiados por f5-razao-escritores.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (url: URL) => readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
const src = (path: string) => read(new URL(`../api/src/${path}`, import.meta.url));

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

describe('junção F5 onda 3: inventário de acesso e rotas no app real', () => {
  it('os três fragmentos da onda 3 vêm logo antes dos da onda 4, na ordem C2, B3, B4, com 7, 3 e 12 rotas', () => {
    // Junção O9: as posições contam a partir do fim da onda 6 (f5-os-faturamento); os fragmentos das ondas seguintes vêm depois.
    const allNames = ROUTE_ACCESS_FRAGMENTS.map((fragment) => fragment.name);
    const names = allNames.slice(0, allNames.indexOf('f5-os-faturamento') + 1);
    // Junção O4/O5: os 4 fragmentos da onda 4 e os 4 da onda 5 entram no fim (conferidos em f5-juncao-o4/o5.test.ts).
    expect(names.slice(-14, -11)).toEqual(['f5-recebimentos', 'f5-lotes', 'f5-reservas-transferencias']);
    expect(names.slice(-18, -14)).toEqual(['f5-estoque', 'f5-pdv-turno', 'f5-agenda', 'f5-pdv-tef']);
    const routes = (name: string) => Object.keys(ROUTE_ACCESS_FRAGMENTS.find((fragment) => fragment.name === name)!.routes).length;
    expect([routes('f5-recebimentos'), routes('f5-lotes'), routes('f5-reservas-transferencias')]).toEqual([7, 3, 12]);
  });

  it('o app de teste (app.ts real) registra as rotas do recebimento, dos lotes, das reservas, dos bloqueios e das transferências', async () => {
    const context = await buildTestApp();
    closers.push(() => context.close());
    for (const [method, url] of [
      ['GET', '/api/purchases/receipts'], ['POST', '/api/purchases/receipts/:id/confirm'], ['GET', '/api/purchases/receipts/:id/preview'],
      ['GET', '/api/inventory/v2/lots'], ['GET', '/api/inventory/v2/lots/expiry-alerts'], ['PATCH', '/api/inventory/v2/lots/:id'],
      ['POST', '/api/inventory/v2/reservations'], ['POST', '/api/inventory/v2/reservations/:id/release'], ['POST', '/api/inventory/v2/blocks/:id/release'],
      ['POST', '/api/inventory/v2/transfers'], ['GET', '/api/inventory/v2/transfers/:id/preview'], ['POST', '/api/inventory/v2/transfers/:id/complete'],
    ] as const) {
      expect(context.app.hasRoute({ method, url }), `${method} ${url}`).toBe(true);
    }
  });
});

describe('junção F5 onda 3: área da trilha dos recursos novos', () => {
  it('recebimento → compras; lote, alerta, reserva, bloqueio e transferência → estoque', () => {
    expect(auditAreasFor('purchase_receipts')).toEqual(['purchases']);
    for (const resource of ['inventory_lots', 'inventory_lot_expiry_alerts', 'inventory_reservations', 'inventory_blocks', 'inventory_transfers']) {
      expect(auditAreasFor(resource), resource).toEqual(['inventory']);
    }
  });
});

describe('junção F5 onda 3: worker de operações', () => {
  it('as cinco rotinas da F5 (mais expurgo-midia-os da FIX-PEND-88 , limpeza-oauth da F7-B3, limpeza-pedidos-ia da F7-FIX-K4 e acerto-limite-ia da F7-LOTE-IA, no fim), nomes únicos, com reservas-expiradas (B4) a cada 5 min', () => {
    const names = OPERATIONS_JOBS.map((job) => job.name);
    expect(names).toEqual(['alertas-validade', 'conferencia-estoque', 'reconsulta-tef', 'limpeza-fotos-os', 'reservas-expiradas', 'expurgo-midia-os', 'limpeza-oauth', 'limpeza-pedidos-ia', 'acerto-limite-ia']);
    expect(new Set(names).size).toBe(names.length);
    expect(OPERATIONS_JOBS.find((job) => job.name === 'reservas-expiradas')!.everyMs).toBe(5 * 60_000);
  });

  it('o script worker:operacoes aponta para o main construído; o cartão rotinas-operacoes vem logo antes do de relatórios (JUNCAO-F6-W4)', () => {
    const scripts = (JSON.parse(read(new URL('../package.json', import.meta.url))) as { scripts: Record<string, string> }).scripts;
    expect(scripts['worker:operacoes']).toBe('node dist/api/src/scheduler/operations.main.js');
    const at = PROVIDER_HEALTH_FACTORIES.indexOf(operationsWorkerHealthEntry);
    expect(PROVIDER_HEALTH_FACTORIES.slice(at, at + 2)).toEqual([operationsWorkerHealthEntry, reportsWorkerHealthEntry]);
    expect(PROVIDER_HEALTH_FACTORIES.filter((factory) => factory === operationsWorkerHealthEntry)).toHaveLength(1);
  });
});

describe('junção F5 onda 3: Vendas movimenta o estoque com a porta real de reservas', () => {
  it('app.ts troca o NoopInventoryPort pelo adaptador ligado às reservas Postgres, nos QUATRO registros (Vendas, funil, faturamento da OS e atendimento)', () => {
    const app = src('app.ts');
    expect(app).toContain("import { createSalesInventoryWithReservations } from './inventory/sales-inventory.wiring.js';");
    expect(app).toMatch(/const salesInventory = sales\.inventory \?\? \(sales\.store \? undefined : createSalesInventoryWithReservations\(/u);
    // Junção O6: o faturamento da OS (E4) usa as MESMAS portas de vendas — o terceiro registro com o adaptador.
    // F7-B2: e o atendimento (venda criada da conversa) é o quarto.
    expect(app.match(/\.\.\.\(salesInventory \? \{ inventory: salesInventory \} : \{\}\),/gu) ?? []).toHaveLength(4);
    const wiring = src('inventory/sales-inventory.wiring.ts');
    expect(wiring).toContain('new InventoryReservationService<LedgerSqlClient>(new PostgresInventoryHoldRepository()');
    expect(wiring).toContain('createPostgresSalesInventoryAdapter({');
  });

  it('venda de contrato recorrente segue sem estoque (decisão da junção) e o espelho do PDV segue no Noop', () => {
    expect(src('scheduler/recurring-contracts.main.ts')).toContain('new NoopInventoryPort<DatabaseTransaction>()');
    expect(src('pos/pos-sales.bridge.ts')).toMatch(/NoopInventoryPort/u);
  });
});

describe('junção F5 onda 3: os downs da onda 3 usam a guarda do FIX-F5-O2 (sem relógio)', () => {
  for (const [name, code] of [
    ['20261213000500_f5_recebimentos.sql', 'DZ23_F5_RECEBIMENTOS_DOWN_NOT_IN_TRANSACTION'],
    ['20261213000520_f5_alertas_validade.sql', 'DZ23_F5_ALERTAS_VALIDADE_DOWN_NOT_IN_TRANSACTION'],
    ['20261213000550_f5_transferencias.sql', 'DZ23_F5_TRANSFERENCIAS_DOWN_NOT_IN_TRANSACTION'],
  ] as const) {
    it(name, () => {
      const down = read(new URL(`down/${name}`, scriptsDir));
      const code$ = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
      const guard = code$.indexOf(F5_DOWN_GUARD);
      expect(guard).toBeGreaterThan(0);
      expect(code$).not.toContain('transaction_timestamp');
      expect(code$).not.toContain('statement_timestamp');
      expect(code$.indexOf(F5_DOWN_MARKER)).toBeGreaterThan(-1);
      expect(code$.indexOf(F5_DOWN_MARKER)).toBeLessThan(guard);
      expect(code$.indexOf(`RAISE EXCEPTION '${code}'`)).toBeGreaterThan(guard);
      const firstChange = Math.min(...['ALTER TABLE', 'DROP ', 'CREATE OR REPLACE', 'DELETE '].map((word) => code$.indexOf(word)).filter((index) => index >= 0));
      expect(guard).toBeLessThan(firstChange);
      // FIX-F5-O3 (B8): o papel é conferido ANTES da transação (quem não é migrador recebe a mensagem do papel).
      expect(code$.indexOf("CURRENT_USER <> 'dz23_migrator'")).toBeGreaterThan(-1);
      expect(code$.indexOf("CURRENT_USER <> 'dz23_migrator'")).toBeLessThan(guard);
    });
  }
});

describe('junção F5 onda 3: ADR-0007 com as decisões da onda', () => {
  it('§2.8/§2.9 com T3 compartilhada (R-F5-13) e o Histórico com R-F5-12 e as quatro tarefas', () => {
    const adr = read(new URL('../../docs/adr/ADR-0007-estoque-e-custo.md', import.meta.url));
    expect(adr).toContain('**T3 COMPARTILHADA** (`FOR KEY SHARE`)');
    expect(adr).not.toMatch(/T2 e depois T5, sem T3\/T4/u);
    expect(adr).toContain('## 9. Histórico');
    for (const ruling of ['R-F5-12 (B4)', 'R-F5-13 (B4)', '**B3.**', '**B4.**', '**B8.**', '**C2.**']) expect(adr, ruling).toContain(ruling);
  });
});
