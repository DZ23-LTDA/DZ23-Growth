import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * JUNÇÃO O16, sem banco. Dados SINTÉTICOS. Confere o artefato guardado do OpenAPI (o `openapi:validate` garante que ele é o
 * mesmo que o servidor gera):
 *   - FIX-O16A (T-O15-01): a trilha de auditoria (lista, histórico e CSV) documenta que, na contagem cega, a conferência diária
 *     de saldo (resource inventory_item_stock) também sai sem found, expected e difference e sem o "diverge em N" antigo.
 */
type Operation = { description?: string };
const stored = JSON.parse(readFileSync(new URL('../docs/openapi/dz23-api-1.0.openapi.json', import.meta.url), 'utf8')) as { paths: Record<string, Record<string, Operation>> };

describe('JUNÇÃO O16 — OpenAPI', () => {
  it.each(['/api/audit', '/api/audit/records/{resource}/{recordId}', '/api/audit/export.csv'])(
    'FIX-O16A (T-O15-01): GET %s documenta a conferência diária de saldo na contagem cega',
    (path) => {
      const description = stored.paths[path]?.get?.description ?? '';
      expect(description).toContain('FIX-O16A');
      expect(description).toContain('conferência diária de saldo');
      expect(description).toContain('inventory_item_stock');
      for (const field of ['found', 'expected', 'difference']) expect(description, field).toContain(field);
      expect(description).toContain('"diverge em N"');
      expect(description).toMatch(/nível de valor não muda/u);
    },
  );

  it('FIX-O16A: o texto da O15A (alerta de validade) continua nas três rotas', () => {
    for (const path of ['/api/audit', '/api/audit/records/{resource}/{recordId}']) {
      expect(stored.paths[path]?.get?.description ?? '').toContain('inventory_lot_expiry_alerts');
    }
    expect(stored.paths['/api/audit/export.csv']?.get?.description).toMatch(/contagem cega.*sem a quantidade/su);
  });
});
