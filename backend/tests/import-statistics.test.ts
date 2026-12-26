import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { IMPORT_STATISTICS_TABLES, IMPORT_TARGETS, ImportService, createStatisticsQueue, inMemoryImportBackend } from '../api/src/imports/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';

import type { ImportBackend, ImportContext } from '../api/src/imports/index.js';

/*
 * FECHO-W7: relatório lento logo depois de importação grande. Ao fim da gravação a API AVISA quais tabelas cresceram; quem
 * atualiza a estatística é a rotina com o papel dono das tabelas. O aviso nunca pode derrubar nem mudar a importação.
 */
const scope = { tenantId: 'tenant-estatistica', companyId: 'empresa-a' };
const content = readFileSync(new URL('./fixtures/imports/windows-1252.csv', import.meta.url));
const allow = { canUpdate: () => true, canRemove: () => true };

async function imported(announceCommit: ImportBackend<unknown>['announceCommit']) {
  const memory = inMemoryImportBackend({ parties: new InMemoryPartiesRepository(), catalog: new InMemoryCatalogRepository() });
  const service = new ImportService<unknown>({ ...memory, ...(announceCommit ? { announceCommit } : {}) } as ImportBackend<unknown>);
  const context: ImportContext<unknown> = { scope, actorId: 'dono-SINTETICO', audit: async () => undefined };
  const preview = await service.preview(context, { target: 'clientes', fileName: 'w.csv', content });
  const commit = () => service.commit(context, preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-estatistica-0001', ...allow });
  return { commit, service, batchId: preview.batchId };
}

describe('aviso de estatística ao fim da importação', () => {
  it('avisa uma vez, depois de gravar, com o destino; repetir a mesma chave não avisa de novo', async () => {
    const seen: string[] = [];
    const { commit, service, batchId } = await imported(async (at, target) => {
      seen.push(`${target}:${(await service.get(at, batchId)).status}`);
    });
    expect(await commit()).toMatchObject({ status: 'concluida', created: 3 });
    expect(await commit()).toMatchObject({ replayed: true });
    expect(seen).toEqual(['clientes:concluida']);
  });

  it('falha no aviso não falha a importação', async () => {
    const announce = vi.fn(async () => { throw new Error('banco SINTETICO fora do ar'); });
    const { commit, service, batchId } = await imported(announce);
    expect(await commit()).toMatchObject({ status: 'concluida', created: 3, failed: 0 });
    expect(announce).toHaveBeenCalledTimes(1);
    expect((await service.get(scope, batchId)).status).toBe('concluida');
  });

  it('todo destino de importação tem as suas tabelas', () => {
    expect(Object.keys(IMPORT_STATISTICS_TABLES).sort()).toEqual([...IMPORT_TARGETS].sort());
    for (const tables of Object.values(IMPORT_STATISTICS_TABLES)) {
      expect(tables).toEqual(expect.arrayContaining(['data_import_batches', 'data_import_rows']));
      for (const table of tables) expect(table).toMatch(/^[a-z_]+$/u);
    }
  });
});

describe('fila da rotina de estatística', () => {
  it('junta avisos repetidos, não roda duas vezes ao mesmo tempo e ignora aviso desconhecido', async () => {
    const rounds: string[][] = [];
    let release: () => void = () => undefined;
    let running = 0;
    const queue = createStatisticsQueue(async (tables) => {
      running += 1;
      expect(running).toBe(1);
      rounds.push([...tables]);
      await new Promise<void>((resolve) => { release = resolve; });
      running -= 1;
    });
    queue.push('clientes');
    queue.push('fornecedores');
    queue.push('clientes');
    queue.push("parties; DROP TABLE x");
    release();
    await vi.waitFor(() => expect(rounds).toHaveLength(2));
    release();
    await queue.idle();
    expect(rounds).toEqual([[...IMPORT_STATISTICS_TABLES.clientes], [...IMPORT_STATISTICS_TABLES.clientes]]);
  });

  it('erro numa rodada chega a quem opera e não para a fila', async () => {
    const errors: string[] = [];
    let round = 0;
    const queue = createStatisticsQueue(async () => { round += 1; if (round === 1) throw new Error('falha SINTETICA'); }, (error) => errors.push((error as Error).message));
    queue.push('produtos');
    await queue.idle();
    queue.push('produtos');
    await queue.idle();
    expect({ round, errors }).toEqual({ round: 2, errors: ['falha SINTETICA'] });
  });
});
