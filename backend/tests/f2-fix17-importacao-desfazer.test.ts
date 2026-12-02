import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { ImportService, inMemoryImportBackend } from '../api/src/imports/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';

import type { ImportContext } from '../api/src/imports/index.js';

/*
 * F2-FIX17 (item 8, M-2 da revisão final): no "desfazer importação", a conferência "em uso" rodava ANTES
 * da transação que remove. Uma venda (ou kit/tabela de preço) gravada nesse meio fazia a exclusão cair
 * no guarda do banco/repositório e o desfazer inteiro falhava — ou, sem guarda, excluía cadastro em uso.
 * Agora a conferência roda DENTRO da transação da remoção (com o registro travado): o que passou a estar
 * em uso fica, com o motivo EM_USO, e o resto do bloco é removido normalmente.
 */
const scope = { tenantId: 'tenant-fix17', companyId: 'empresa-a' };
const fixture = (name: string) => readFileSync(new URL(`./fixtures/imports/${name}`, import.meta.url));
const allow = { canUpdate: () => true, canRemove: () => true };

function context(): ImportContext<unknown> {
  return { scope, actorId: 'user-dono', audit: async () => undefined };
}

describe('F2-FIX17: desfazer importação confere "em uso" dentro da transação da remoção', () => {
  it('pessoas: venda gravada entre a listagem e a remoção → fica com EM_USO; as outras saem', async () => {
    const parties = new InMemoryPartiesRepository();
    const catalog = new InMemoryCatalogRepository();
    const backend = inMemoryImportBackend({ parties, catalog });
    const service = new ImportService(backend);
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-fix17-pessoas', ...allow });
    const created = (await service.rows(scope, preview.batchId, { status: 'criada', page: 1, pageSize: 50 })).items;
    expect(created).toHaveLength(3);

    const seenTx: unknown[] = [];
    const original = backend.writers.parties.isReferenced.bind(backend.writers.parties);
    backend.writers.parties.isReferenced = async (at, id, tx) => { seenTx.push(tx); return original(at, id, tx); };

    // A 1ª transação do desfazer é o "claim" (lote → processando); a venda chega na 2ª, a da remoção.
    let opened = 0;
    const inner = backend.transaction;
    backend.transaction = (at, work) => {
      opened += 1;
      if (opened === 2) parties.setReferenced(scope, created[0]!.recordId!);
      return inner(at, work);
    };

    const undo = await service.undo(context(), preview.batchId, allow);
    expect(undo).toMatchObject({ removed: 2, kept: 1 });
    expect(undo.keptReasons).toEqual([expect.objectContaining({ recordId: created[0]!.recordId, reason: 'EM_USO' })]);
    expect((await parties.list(scope, { page: 1, pageSize: 50 })).items.map((party) => party.id)).toEqual([created[0]!.recordId]);
    expect(seenTx.length).toBeGreaterThan(0);
    expect(seenTx.every((tx) => tx !== undefined)).toBe(true);
  });

  it('catálogo: item que entrou em uso entre a listagem e a remoção → fica com EM_USO (o desfazer não falha)', async () => {
    const used = new Set<string>();
    const parties = new InMemoryPartiesRepository();
    const catalog = new InMemoryCatalogRepository({ references: [(_scope, itemId) => used.has(itemId)] });
    const backend = inMemoryImportBackend({ parties, catalog });
    const service = new ImportService(backend);
    const csv = 'SKU;Nome;Unidade;Preço de venda\nFIX17-A;Produto A;UN;10,00\nFIX17-B;Produto B;UN;12,00\n';
    const preview = await service.preview(context(), { target: 'produtos', fileName: 'p.csv', content: Buffer.from(csv) });
    expect(preview.counts.valid).toBe(2);
    await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-fix17-catalogo', ...allow });
    const created = (await service.rows(scope, preview.batchId, { status: 'criada', page: 1, pageSize: 50 })).items;
    expect(created).toHaveLength(2);

    let opened = 0;
    const inner = backend.transaction;
    backend.transaction = (at, work) => {
      opened += 1;
      if (opened === 2) used.add(created[1]!.recordId!);
      return inner(at, work);
    };

    const undo = await service.undo(context(), preview.batchId, allow);
    expect(undo).toMatchObject({ removed: 1, kept: 1 });
    expect(undo.keptReasons).toEqual([expect.objectContaining({ recordId: created[1]!.recordId, reason: 'EM_USO' })]);
    expect((await catalog.list(scope, { page: 1, pageSize: 50 })).items.map((item) => item.id)).toEqual([created[1]!.recordId]);
  });
});
