import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * F5-B4 (ADR-0007 §2.8): a reserva e o bloqueio gravam na linha do depósito × lote SÓ `reserved` e `blocked` (o "em
 * mãos", a empresa, a unidade e o razão são só do repositório do razão, F5-B2). Varre os módulos da B4
 * (`inventory/reservations`, `inventory/transfers`) e os dois plugins: o único escritor de saldo é o repositório da
 * reserva/bloqueio, e cada UPDATE dele na linha do depósito × lote mexe só nessas duas colunas (mais `updated_by`).
 * A transferência não escreve saldo nenhum: tudo passa pelo `post` do razão.
 */
const root = fileURLToPath(new URL('../api/src/', import.meta.url));
const HOLDS = 'inventory/reservations/reservation.repository.ts';
const WRITER = /(INSERT\s+INTO|UPDATE)\s+(?:public\.)?(inventory_stock_movements|inventory_item_stock|inventory_stock_balances|inventory_location_balances)\b/giu;

function files(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return files(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('F5-B4: quem escreve saldo na reserva, no bloqueio e na transferência', () => {
  const scanned = [...files(join(root, 'inventory/reservations')), ...files(join(root, 'inventory/transfers')),
    join(root, 'plugins/inventory-reservations.ts'), join(root, 'plugins/inventory-transfers.ts')];

  it('só o repositório da reserva/bloqueio escreve saldo, e só na linha do depósito × lote (nunca movimento, empresa ou unidade)', () => {
    const writers = new Map<string, string[]>();
    for (const path of scanned) {
      const found = [...readFileSync(path, 'utf8').matchAll(WRITER)].map((match) => `${match[1]!.toUpperCase().replace(/\s+/gu, ' ')} ${match[2]!.toLowerCase()}`);
      if (found.length > 0) writers.set(relative(root, path).replace(/\\/gu, '/'), [...new Set(found)].sort());
    }
    expect([...writers.entries()]).toEqual([[HOLDS, ['UPDATE inventory_location_balances']]]);
  });

  it('cada UPDATE da linha do depósito × lote muda só reserved, blocked e updated_by', () => {
    const source = readFileSync(join(root, HOLDS), 'utf8');
    const updates = [...source.matchAll(/UPDATE\s+public\.inventory_location_balances\s+SET\s+([\s\S]*?)\s+WHERE/gu)];
    expect(updates.length).toBeGreaterThan(0);
    for (const update of updates) {
      const columns = update[1]!.split(',').map((assignment) => assignment.split('=')[0]!.trim()).sort();
      expect(columns).toEqual(['blocked', 'reserved', 'updated_by']);
    }
    expect(source).not.toMatch(/\bon_hand\s*=/u);
  });
});
