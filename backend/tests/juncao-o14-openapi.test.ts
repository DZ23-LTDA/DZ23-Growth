import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * JUNÇÃO O14, sem banco. Dados SINTÉTICOS. Confere o artefato guardado do OpenAPI (o `openapi:validate` garante que ele é o
 * mesmo que o servidor gera):
 *   - FIX-O14B (Ruling R-O14B-01): o 409 INVENTORY_COUNT_IN_PROGRESS aparece no envelope e na descrição das cinco escritas
 *     manuais do estoque (reserva, bloqueio, movimento manual, conclusão da transferência e da produção), e só nelas;
 *   - T-O13-01 (TRIAGEM-O13): o 409 de POST /api/purchases/receipts/{id}/confirm diz quando vem o
 *     PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED e o que ele traz (details.enteredNotes, hiddenEnteredNoteRefs, cancelPath, dismissPath).
 */
type Envelope = { description?: string; content?: Record<string, { schema?: { properties?: { error?: { properties?: { code?: { enum?: string[] } } } } } }> };
type Operation = { description?: string; responses?: Record<string, Envelope> };
const stored = JSON.parse(readFileSync(new URL('../docs/openapi/dz23-api-1.0.openapi.json', import.meta.url), 'utf8')) as { paths: Record<string, Record<string, Operation>> };

const codes409 = (operation: Operation | undefined) => operation?.responses?.['409']?.content?.['application/json']?.schema?.properties?.error?.properties?.code?.enum ?? [];

const BLIND_WRITES = [
  '/api/inventory/v2/reservations',
  '/api/inventory/v2/blocks',
  '/api/inventory/v2/movements',
  '/api/inventory/v2/transfers/{id}/complete',
  '/api/inventory/v2/production-orders/{id}/complete',
] as const;

describe('JUNÇÃO O14 — OpenAPI', () => {
  it.each(BLIND_WRITES)('POST %s documenta o 409 INVENTORY_COUNT_IN_PROGRESS (envelope e descrição)', (path) => {
    const operation = stored.paths[path]?.post;
    expect(operation, path).toBeDefined();
    expect(codes409(operation)).toContain('INVENTORY_COUNT_IN_PROGRESS');
    expect(operation?.responses?.['409']?.description).toContain('INVENTORY_COUNT_IN_PROGRESS');
    expect(operation?.description).toMatch(/INVENTORY_COUNT_IN_PROGRESS ANTES de gravar/u);
    expect(operation?.description).toContain('blindCount: true');
  });

  it('as leituras e as outras escritas do estoque não ganharam o código (só as cinco escritas manuais recusam)', () => {
    const others = Object.entries(stored.paths)
      .filter(([path]) => path.startsWith('/api/inventory/v2/') && !(BLIND_WRITES as readonly string[]).includes(path))
      .flatMap(([path, methods]) => Object.entries(methods).map(([method, operation]) => ({ route: `${method.toUpperCase()} ${path}`, operation })))
      .filter(({ operation }) => codes409(operation).includes('INVENTORY_COUNT_IN_PROGRESS'))
      .map(({ route }) => route);
    expect(others).toEqual([]);
  });

  it('T-O13-01: o 409 do confirm do recebimento explica o PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED', () => {
    const confirm = stored.paths['/api/purchases/receipts/{id}/confirm']?.post;
    expect(codes409(confirm)).toContain('PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED');
    const description = confirm?.responses?.['409']?.description ?? '';
    for (const part of ['PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED', 'details.enteredNotes', 'hiddenEnteredNoteRefs', 'cancelPath', 'dismissPath']) {
      expect(description, part).toContain(part);
    }
    expect(confirm?.description).not.toContain('xmlReceiptId');
  });

  it('FIX-O14A e FIX-O14C: os campos novos estão nas descrições das rotas', () => {
    expect(stored.paths['/api/purchases/receipts/{id}/preview']?.get?.description).toMatch(/enteredNotesBefore.*hiddenEnteredNotesBefore/su);
    expect(stored.paths['/api/purchases/receipts/{id}/preview']?.get?.description).toContain('blindCountActive');
    expect(stored.paths['/api/purchases/returns/preview']?.post?.description).toContain('blindCountActive');
    expect(stored.paths['/api/pos/v2/devices/{id}/sales']?.post?.description).toContain('cliente_removido');
  });
});
