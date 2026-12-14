import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * F5-B2 (ADR-0007 §2.1 "um único serviço grava"; auditoria das ondas 0+1, item 1): varredura de quem ESCREVE no razão e nos
 * três saldos (`inventory_stock_movements`, `inventory_item_stock`, `inventory_stock_balances`, `inventory_location_balances`)
 * em backend/api/src. Só o repositório do razão escreve. Os dois escritores LEGADOS que ainda existem têm dono em outra
 * tarefa (não podem ser mexidos pela B2) e ficam listados aqui com o motivo; qualquer escritor NOVO faz o teste falhar.
 *   - fiscal-focus/drizzle-fiscal-product-import.repository.ts — importação de produtos da NF-e da F2-I2 (ADR-0007 P-06):
 *     a C3 leva para o razão e a L1 corta (R-F5-01). Grava movimento sem depósito e o saldo da unidade, sem a empresa.
 *   - workspace-records/workspace-records.repository.ts — estoque inicial do cadastro antigo de produtos (workspace_records,
 *     recurso legado; só a L1 mexe em workspace-records/*): grava só o movimento legado, sem saldo.
 * Venda e estorno do PDV antigo, movimento manual e kit passam pelo razão desde a B2 (prova: f5-razao-concorrencia).
 * Exceção NOMEADA (R-F5-12, junção da onda 3): o repositório de reservas e bloqueios da B4 escreve na linha do depósito × lote
 * SÓ `reserved`/`blocked` (ADR-0007 §2.8), nunca `on_hand` nem valor — conferido aqui coluna a coluna e em
 * `inventory-holds-escritor.test.ts`.
 */
const root = fileURLToPath(new URL('../api/src/', import.meta.url));
const WRITER = /(INSERT\s+INTO|UPDATE)\s+(?:public\.)?(inventory_stock_movements|inventory_item_stock|inventory_stock_balances|inventory_location_balances)\b/giu;
const LEDGER = 'inventory/ledger/stock-ledger.repository.ts';
/** R-F5-12: escritor permitido de `reserved`/`blocked` (B4). */
const HOLDS = 'inventory/reservations/reservation.repository.ts';
const HOLD_COLUMNS = new Set(['reserved', 'blocked', 'updated_by', 'updated_at']);
const KNOWN_LEGACY: Record<string, string> = {
  'fiscal-focus/drizzle-fiscal-product-import.repository.ts': 'importação F2-I2 — C3 leva ao razão, L1 corta (R-F5-01)',
  'workspace-records/workspace-records.repository.ts': 'estoque inicial do cadastro antigo de produtos — L1',
};

function files(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return name === 'migration' ? [] : files(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('quem escreve no razão de estoque e nos saldos', () => {
  it('só o repositório do razão (mais os dois legados com dono, listados) escreve movimento ou saldo', () => {
    const writers = new Map<string, string[]>();
    for (const path of files(root)) {
      const source = readFileSync(path, 'utf8');
      const found = [...source.matchAll(WRITER)].map((match) => match[2]!.toLowerCase());
      if (found.length > 0) writers.set(relative(root, path).replace(/\\/gu, '/'), [...new Set(found)].sort());
    }
    expect(writers.get(LEDGER)).toEqual(['inventory_item_stock', 'inventory_location_balances', 'inventory_stock_balances', 'inventory_stock_movements']);
    expect(writers.get(HOLDS)).toEqual(['inventory_location_balances']);
    const others = [...writers.keys()].filter((file) => file !== LEDGER && file !== HOLDS).sort();
    expect(others).toEqual(Object.keys(KNOWN_LEGACY).sort());
    // O caminho antigo do estoque (PDV, manual) não escreve mais por conta própria.
    expect(writers.has('inventory/inventory-stock.service.ts')).toBe(false);
  });

  it('R-F5-12: o repositório de reservas só faz UPDATE de reserved/blocked na linha do depósito × lote (nunca INSERT, on_hand nem valor)', () => {
    const source = readFileSync(join(root, HOLDS), 'utf8');
    expect(source).not.toMatch(/INSERT\s+INTO\s+(?:public\.)?inventory_location_balances\b/iu);
    // FIX-F5-O3 (B8): o SET vai até o WHERE de FORA dos parênteses (subconsulta no SET com WHERE próprio não corta a lista)
    // e o comando termina no fim do SQL (crase) ou no `;`.
    const updates = [...source.matchAll(/UPDATE\s+(?:public\.)?inventory_location_balances\s+SET\s+([^`;]*)/giu)].map((match) => topLevelSet(match[1]!));
    expect(updates.length).toBeGreaterThan(0);
    for (const set of updates) {
      const columns = [...set.matchAll(/(?:^|,)\s*([a-z_]+)\s*=/giu)].map((match) => match[1]!.toLowerCase());
      expect(columns.length).toBeGreaterThan(0);
      for (const column of columns) expect(HOLD_COLUMNS.has(column), column).toBe(true);
    }
    // A regra de recorte em si: o WHERE de dentro da subconsulta não encerra o SET.
    expect(topLevelSet('reserved = (SELECT 1 WHERE true), on_hand = 0 WHERE id = 1')).toBe('reserved = (), on_hand = 0');
  });
});

/** O SET até o primeiro WHERE fora de parênteses; o conteúdo dos parênteses sai (as atribuições ficam no nível de cima). */
function topLevelSet(text: string): string {
  let depth = 0;
  let out = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '(') depth += 1;
    if (depth === 0 && /^\s+WHERE\b/iu.test(text.slice(index))) return out.trim();
    if (depth === 0 || char === '(' || (char === ')' && depth === 1)) out += char;
    if (char === ')') depth = Math.max(0, depth - 1);
  }
  return out.trim();
}
