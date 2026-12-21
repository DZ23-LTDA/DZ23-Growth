import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * JUNÇÃO O16, sem banco. Dados SINTÉTICOS. Confere o artefato guardado do OpenAPI (o `openapi:validate` garante que ele é o
 * mesmo que o servidor gera):
 *   - FIX-O16A (T-O15-01): a trilha de auditoria (lista, histórico e CSV) documenta que, na contagem cega, a conferência diária
 *     de saldo (resource inventory_item_stock) também sai sem o "diverge em N" antigo; a lista e o histórico, sem found,
 *     expected e difference.
 *   - FIX-O17A (T-O16-07): o CSV não tem `changes`, então a descrição dele não promete corte de found/expected/difference
 *     (só o resumo muda) e diz que o CSV não traz `changes`.
 *   - FIX-O17A (T-O16-01): as três rotas documentam que o nível saldo_zero_com_valor sai do resumo (e, na lista e no histórico,
 *     de changes.level, que vira valor_oculto) durante a contagem cega.
 */
type Operation = { description?: string };
const stored = JSON.parse(readFileSync(new URL('../docs/openapi/dz23-api-1.0.openapi.json', import.meta.url), 'utf8')) as { paths: Record<string, Record<string, Operation>> };
const describedAs = (path: string) => stored.paths[path]?.get?.description ?? '';

describe('JUNÇÃO O16 — OpenAPI', () => {
  it.each(['/api/audit', '/api/audit/records/{resource}/{recordId}', '/api/audit/export.csv'])(
    'FIX-O16A (T-O15-01): GET %s documenta a conferência diária de saldo na contagem cega',
    (path) => {
      const description = describedAs(path);
      expect(description).toContain('FIX-O16A');
      expect(description).toContain('conferência diária de saldo');
      expect(description).toContain('inventory_item_stock');
      expect(description).toContain('"diverge em N"');
    },
  );

  it.each(['/api/audit', '/api/audit/records/{resource}/{recordId}'])(
    'FIX-O16A + FIX-O17A: GET %s (com changes) documenta o corte de found/expected/difference e o nível saldo_zero_com_valor',
    (path) => {
      const description = describedAs(path);
      for (const field of ['found', 'expected', 'difference']) expect(description, field).toContain(field);
      expect(description).toMatch(/empresa_x_razao_valor não muda/u);
      expect(description).toContain('T-O16-01');
      expect(description).toContain('saldo_zero_com_valor');
      expect(description).toContain('changes.level');
      expect(description).toContain('valor_oculto');
    },
  );

  it('FIX-O17A (T-O16-07): o CSV não promete found/expected/difference (não tem changes) e cita o nível saldo_zero_com_valor', () => {
    const description = describedAs('/api/audit/export.csv');
    for (const field of ['found', 'expected', 'difference']) expect(description, field).not.toContain(field);
    expect(description).toContain('não traz `changes`');
    expect(description).toContain('T-O16-07');
    expect(description).toContain('T-O16-01');
    expect(description).toContain('saldo_zero_com_valor');
  });

  it('FIX-O16A: o texto da O15A (alerta de validade) continua nas três rotas', () => {
    for (const path of ['/api/audit', '/api/audit/records/{resource}/{recordId}']) {
      expect(describedAs(path)).toContain('inventory_lot_expiry_alerts');
    }
    expect(describedAs('/api/audit/export.csv')).toMatch(/contagem cega.*sem a quantidade/su);
  });
});
