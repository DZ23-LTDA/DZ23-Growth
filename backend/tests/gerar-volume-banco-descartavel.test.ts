import { describe, expect, it } from 'vitest';

import { assertDisposableDatabase, generateReportsVolume } from '../scripts/relatorios/gerar-volume-sintetico.js';

import type { Client } from 'pg';

/*
 * FIX-AUD-W8: o gerador de volume desliga gatilhos e grava centenas de milhares de linhas. Ele só pode rodar em banco de teste
 * reconhecido pelo NOME (`dz23_test` do CI ou `dz23_f6_<tarefa>`), nesta máquina, pela linha de comando ou chamado por um teste.
 */
const url = (database: string, host = '127.0.0.1:55433') => `postgresql://dz23_migrator:placeholder@${host}/${database}`;

/** Conexão falsa: responde o nome do banco, guarda o que foi pedido e para no BEGIN. */
function connection(database: string | undefined, host: string | undefined = '127.0.0.1') {
  const asked: string[] = [];
  const client = {
    host,
    query: async (text: string) => {
      asked.push(text);
      if (text === 'BEGIN') throw new Error('CHEGOU_NO_BEGIN');
      return { rows: database === undefined ? [] : [{ name: database }] };
    },
  } as unknown as Client;
  return { client, asked };
}

describe('gerador de volume: só banco descartável', () => {
  it('aceita o banco do CI e os das tarefas da F6, nesta máquina', () => {
    for (const database of ['dz23_test', 'dz23_f6_h2', 'dz23_f6_h2_900mil']) {
      for (const host of ['127.0.0.1:55433', 'localhost:5432', '[::1]:5432']) expect(() => assertDisposableDatabase(url(database, host), 'test')).not.toThrow();
    }
  });

  it('recusa qualquer outro nome, mesmo local, sem repetir a URL no erro', () => {
    for (const database of ['', 'dz23', 'postgres', 'dz23_v1', 'dz23_producao', 'dz23_f6_', 'dz23_test_real', 'x_dz23_test', 'DZ23_TEST', 'dz23_f6_h2%2Foutro']) {
      expect(() => assertDisposableDatabase(url(database), 'test'), database).toThrow(/^VOLUME_DATABASE_NOT_DISPOSABLE$/u);
    }
  });

  it('recusa servidor de fora, produção e parâmetro que troca o servidor', () => {
    expect(() => assertDisposableDatabase(url('dz23_test', 'banco.exemplo:5432'), 'test')).toThrow('VOLUME_DATABASE_NOT_LOCAL');
    expect(() => assertDisposableDatabase(url('dz23_test'), 'production')).toThrow('VOLUME_DATABASE_NOT_LOCAL');
    expect(() => assertDisposableDatabase(`${url('dz23_test')}?host=banco.exemplo`, 'test')).toThrow('VOLUME_DATABASE_NOT_LOCAL');
  });

  it('chamado direto (como os testes de volume chamam): confere o nome que o banco responde ANTES de abrir a transação', async () => {
    for (const database of ['dz23', 'dz23_v1', undefined]) {
      const { client, asked } = connection(database);
      await expect(generateReportsVolume(client), String(database)).rejects.toThrow('VOLUME_DATABASE_NOT_DISPOSABLE');
      expect(asked).toEqual(['SELECT current_database()::text AS name']);
    }
    const remote = connection('dz23_test', 'banco.exemplo');
    await expect(generateReportsVolume(remote.client)).rejects.toThrow('VOLUME_DATABASE_NOT_LOCAL');
    expect(remote.asked).not.toContain('BEGIN');
    await expect(generateReportsVolume(connection('dz23_f6_h2').client)).rejects.toThrow('CHEGOU_NO_BEGIN');
  });
});
