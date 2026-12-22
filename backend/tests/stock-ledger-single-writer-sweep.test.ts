import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * FIX-O10B (B-01 da revisão independente F5-J3): uma só porta de estoque. Só o razão
 * (`inventory/ledger/stock-ledger.repository.ts`) grava em `inventory_stock_movements`; nenhum outro
 * arquivo do backend insere, altera ou apaga movimento por fora dele (as migrações ficam fora: são o
 * banco, não o app).
 */

const SOURCE_ROOT = fileURLToPath(new URL('../api/src/', import.meta.url));
const ALLOWED_WRITERS = new Set(['inventory/ledger/stock-ledger.repository.ts']);
const EXCLUDED_PREFIXES = ['database/migration/'] as const;

const WRITE_PATTERNS: readonly RegExp[] = [
  /INSERT\s+INTO\s+(?:public\.)?inventory_stock_movements\b/i,
  /UPDATE\s+(?:public\.)?inventory_stock_movements\b/i,
  /DELETE\s+FROM\s+(?:public\.)?inventory_stock_movements\b/i,
  /\.(?:insert|update|delete)\(\s*inventoryStockMovements\b/,
];

function walk(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return walk(path);
    return path.endsWith('.ts') && !path.endsWith('.d.ts') ? [path] : [];
  });
}

function writersOutsideTheLedger(): string[] {
  const hits: string[] = [];
  for (const path of walk(SOURCE_ROOT)) {
    const file = relative(SOURCE_ROOT, path).split(sep).join('/');
    if (ALLOWED_WRITERS.has(file) || EXCLUDED_PREFIXES.some((prefix) => file.startsWith(prefix))) continue;
    const text = readFileSync(path, 'utf8');
    for (const pattern of WRITE_PATTERNS) {
      const match = pattern.exec(text);
      if (match) {
        const line = text.slice(0, match.index).split('\n').length;
        hits.push(`${file}:${line} ${match[0]}`);
      }
    }
  }
  return hits;
}

describe('FIX-O10B (B-01): só o razão grava movimento de estoque', () => {
  it('nenhum arquivo do backend fora do razão grava em inventory_stock_movements', () => {
    expect(writersOutsideTheLedger()).toEqual([]);
  });

  it('a varredura enxerga o próprio razão (não está cega)', () => {
    const ledger = readFileSync(join(SOURCE_ROOT, 'inventory/ledger/stock-ledger.repository.ts'), 'utf8');
    expect(WRITE_PATTERNS.some((pattern) => pattern.test(ledger))).toBe(true);
  });
});
