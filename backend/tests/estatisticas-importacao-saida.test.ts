import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/*
 * FIX-AUD-W8: a rotina `estatisticas-importacao --ouvir` encerrada pelo supervisor (SIGTERM) precisa sair com erro quando alguma
 * atualização falhou enquanto ouvia. O script roda inteiro aqui, com a conexão do Postgres trocada por um dublê.
 */
const fake = vi.hoisted(() => ({ clients: [] as Array<{ notify(target: string): void; ended: boolean }>, analyzeFails: false }));

vi.mock('pg', () => ({
  Client: class extends EventEmitter {
    ended = false;
    constructor() {
      super();
      fake.clients.push(this);
    }
    async connect() { /* dublê */ }
    async end() { this.ended = true; }
    async query(text: string) {
      if (text.includes('current_user')) return { rows: [{ role: 'dz23_migrator' }] };
      if (text.startsWith('ANALYZE') && fake.analyzeFails) throw new Error('falha SINTETICA');
      return { rows: [] };
    }
    notify(target: string) { this.emit('notification', { payload: target }); }
  },
}));

const argv = process.argv;
let output: string[];

beforeEach(() => {
  vi.resetModules();
  fake.clients.length = 0;
  output = [];
  process.argv = ['node', 'estatisticas-importacao', '--ouvir'];
  process.exitCode = undefined;
  vi.stubEnv('DATABASE_MIGRATION_URL', 'postgresql://dz23_migrator@127.0.0.1:1/sintetico');
  vi.spyOn(console, 'log').mockImplementation((line: string) => { output.push(line); });
  vi.spyOn(console, 'error').mockImplementation((line: string) => { output.push(line); });
});

afterEach(() => {
  process.argv = argv;
  process.exitCode = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Sobe a rotina, grava uma importação e encerra pelo sinal. Devolve o código de saída. */
async function listenImportAndStop(analyzeFails: boolean): Promise<typeof process.exitCode> {
  fake.analyzeFails = analyzeFails;
  const stops: Array<() => void> = [];
  vi.spyOn(process, 'once').mockImplementation(((event: string, listener: () => void) => {
    if (event === 'SIGTERM') stops.push(listener);
    return process;
  }) as typeof process.once);
  await import('../scripts/estatisticas-importacao.js');
  await vi.waitFor(() => expect(stops).toHaveLength(1));
  const [client] = fake.clients;
  client!.notify('clientes');
  await vi.waitFor(() => expect(output.join('\n')).toContain(analyzeFails ? 'IMPORT_STATISTICS_FAILED' : '"tables":["parties"'));
  stops[0]!();
  await vi.waitFor(() => expect(client!.ended).toBe(true));
  return process.exitCode;
}

it('uma atualização falhou enquanto ouvia: o encerramento normal não apaga o código de erro', async () => {
  expect(await listenImportAndStop(true)).toBe(1);
});

it('sem falha, o encerramento normal continua sendo sucesso', async () => {
  expect((await listenImportAndStop(false)) ?? 0).toBe(0);
});
