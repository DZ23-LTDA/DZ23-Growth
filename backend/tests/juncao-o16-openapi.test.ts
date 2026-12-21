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
 *   - FIX-O18B (T-O17-02/03): a descrição não publica mais a troca reveladora ("empresa_x_razao_valor não muda" e "só nasce com a
 *     quantidade da empresa igual a zero"): os DOIS níveis de valor saem iguais (resumo neutro, valor_oculto, blindCount) e, na
 *     lista e no histórico, sem foundCents, expectedCents e differenceCents, mesmo para quem vê custo.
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
      expect(description).toContain('T-O16-01');
      expect(description).toContain('saldo_zero_com_valor');
      expect(description).toContain('changes.level');
      expect(description).toContain('valor_oculto');
      // FIX-O18B (T-O17-02/03): os dois níveis de valor iguais e sem os *Cents; nada diz qual nível vira o quê.
      expect(description).toContain('T-O17-02');
      expect(description).toContain('T-O17-03');
      expect(description).toContain('empresa_x_razao_valor');
      for (const field of ['foundCents', 'expectedCents', 'differenceCents']) expect(description, field).toContain(field);
      expect(description).toMatch(/mesmo para quem vê custo/u);
      expect(description).not.toMatch(/empresa_x_razao_valor não muda/u);
      expect(description).not.toMatch(/igual a zero|só nasce/u);
    },
  );

  it('FIX-O17A (T-O16-07): o CSV não promete found/expected/difference (não tem changes) e cita o nível saldo_zero_com_valor', () => {
    const description = describedAs('/api/audit/export.csv');
    for (const field of ['found', 'expected', 'difference']) expect(description, field).not.toContain(field);
    expect(description).toContain('não traz `changes`');
    expect(description).toContain('T-O16-07');
    expect(description).toContain('T-O16-01');
    expect(description).toContain('saldo_zero_com_valor');
    // FIX-O18B (T-O17-02): o CSV também trata os dois níveis de valor iguais, sem dizer qual vira o quê.
    expect(description).toContain('T-O17-02');
    expect(description).toContain('empresa_x_razao_valor');
    expect(description).not.toMatch(/não muda\b|igual a zero|só nasce/u);
  });

  it('FIX-O16A: o texto da O15A (alerta de validade) continua nas três rotas', () => {
    for (const path of ['/api/audit', '/api/audit/records/{resource}/{recordId}']) {
      expect(describedAs(path)).toContain('inventory_lot_expiry_alerts');
    }
    expect(describedAs('/api/audit/export.csv')).toMatch(/contagem cega.*sem a quantidade/su);
  });
});
