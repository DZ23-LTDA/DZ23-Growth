import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * JUNÇÃO O15, sem banco. Dados SINTÉTICOS. Confere o artefato guardado do OpenAPI (o `openapi:validate` garante que ele é o
 * mesmo que o servidor gera):
 *   - FIX-O15A (R4-M-01 e R4-B-04): blindCount nos itens de GET /api/search e da trilha de auditoria (lista, histórico e CSV);
 *   - FIX-O15B (R4-B-02, Ruling R-O15B-01): o 409 INVENTORY_COUNT_IN_PROGRESS no envelope e na descrição de POST /api/purchases/returns,
 *     e os campos de valor ocultos da devolução no 201, na repetição, no GET e na lista;
 *   - FIX-O15B (R4-B-01): a repetição conferida antes da recusa nas escritas manuais de reserva, bloqueio e movimento.
 */
type Envelope = { description?: string; content?: Record<string, { schema?: { properties?: { error?: { properties?: { code?: { enum?: string[] } } } } } }> };
type Operation = { description?: string; responses?: Record<string, Envelope> };
const stored = JSON.parse(readFileSync(new URL('../docs/openapi/dz23-api-1.0.openapi.json', import.meta.url), 'utf8')) as { paths: Record<string, Record<string, Operation>> };

const codes409 = (operation: Operation | undefined) => operation?.responses?.['409']?.content?.['application/json']?.schema?.properties?.error?.properties?.code?.enum ?? [];

describe('JUNÇÃO O15 — OpenAPI', () => {
  it('FIX-O15A (R4-M-01): GET /api/search documenta blindCount no item de produto em contagem cega', () => {
    const description = stored.paths['/api/search']?.get?.description ?? '';
    expect(description).toContain('blindCount: true');
    expect(description).toContain('inventory.approve');
  });

  it.each(['/api/audit', '/api/audit/records/{resource}/{recordId}'])('FIX-O15A (R4-B-04): GET %s documenta blindCount no item', (path) => {
    const description = stored.paths[path]?.get?.description ?? '';
    expect(description).toContain('blindCount: true');
    expect(description).toContain('inventory_lot_expiry_alerts');
    expect(description).toContain('onHandMilli');
  });

  it('FIX-O15A (R4-B-04): o CSV da trilha diz que o resumo sai sem a quantidade', () => {
    expect(stored.paths['/api/audit/export.csv']?.get?.description).toMatch(/contagem cega.*sem a quantidade/su);
  });

  it('FIX-O15B (Ruling R-O15B-01): POST /api/purchases/returns documenta o 409 INVENTORY_COUNT_IN_PROGRESS e a repetição', () => {
    const confirm = stored.paths['/api/purchases/returns']?.post;
    expect(codes409(confirm)).toContain('INVENTORY_COUNT_IN_PROGRESS');
    expect(confirm?.responses?.['409']?.description).toContain('INVENTORY_COUNT_IN_PROGRESS');
    expect(confirm?.description).toMatch(/INVENTORY_COUNT_IN_PROGRESS ANTES de gravar/u);
    expect(confirm?.description).toContain('depósito do recebimento');
    expect(confirm?.description).toMatch(/repetição.*\(200\)/su);
  });

  it('FIX-O15B (R4-B-02, hipótese c): devolução, GET e lista documentam os campos de valor ocultos com blindCount', () => {
    const operations = [
      stored.paths['/api/purchases/returns']?.post,
      stored.paths['/api/purchases/returns']?.get,
      stored.paths['/api/purchases/returns/{id}']?.get,
    ];
    for (const operation of operations) {
      const description = operation?.description ?? '';
      for (const field of ['valueCents', 'costDifferenceCents', 'abatedCents', 'supplierCreditCents', 'blindCount: true']) {
        expect(description, field).toContain(field);
      }
    }
  });

  it('FIX-O16C (T-O15-04, R-O15-RB02): as rotas de devolução documentam que a baixa e o crédito do fornecedor mostram o valor exato a quem acessa o financeiro', () => {
    const operations = [
      stored.paths['/api/purchases/returns']?.post,
      stored.paths['/api/purchases/returns']?.get,
      stored.paths['/api/purchases/returns/{id}']?.get,
    ];
    for (const operation of operations) {
      const description = operation?.description ?? '';
      expect(description).toContain('R-O15-RB02');
      expect(description).toContain('R-F5-20');
      expect(description).toMatch(/baixa da conta a pagar e o crédito do fornecedor/u);
      expect(description).toMatch(/valor exato.*acesso ao financeiro/su);
      expect(description).toMatch(/outro depósito.*permissão financeira/su);
    }
  });
  it('a prévia e as leituras da devolução não ganharam o 409 da contagem (só a confirmação recusa)', () => {
    expect(codes409(stored.paths['/api/purchases/returns/preview']?.post)).not.toContain('INVENTORY_COUNT_IN_PROGRESS');
    expect(codes409(stored.paths['/api/purchases/returns/{id}']?.get)).not.toContain('INVENTORY_COUNT_IN_PROGRESS');
  });

  it.each(['/api/inventory/v2/reservations', '/api/inventory/v2/blocks', '/api/inventory/v2/movements'])(
    'FIX-O15B (R4-B-01): POST %s diz que a repetição é conferida antes da recusa',
    (path) => {
      expect(stored.paths[path]?.post?.description).toMatch(/repetição com uma chave já usada é conferida ANTES da recusa/u);
    },
  );
});
