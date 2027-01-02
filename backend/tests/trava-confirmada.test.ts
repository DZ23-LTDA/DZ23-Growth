import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AssetService } from '../api/src/assets/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { MEMORY_MODULES, forgetMessageMemory } from '../api/src/ai/sofia/memory/forget-record-memory.js';
import { conversationErasePorts } from '../api/src/composition/sofia/sofia-forget.executor.js';
import { HeldLockLostError, withoutLock } from '../api/src/database/index.js';
import { HELD_IDLE_MS, whileHeld } from '../api/src/database/held-connection.js';
import { DocumentService } from '../api/src/documents/index.js';
import { PrivacyEraseJobs } from '../api/src/privacy/subject-requests/erase-jobs.js';
import { purgeExpiredMedia } from '../api/src/service-orders/attachments/media-retention.job.js';
import { S3StorageAdapter } from '../api/src/storage/connection/s3-storage.adapter.js';
import { createStorageConnectionConfig } from '../api/src/storage/connection/storage.config.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import type { DatabaseService, WhileLocked } from '../api/src/database/index.js';

/*
 * O que não tem volta (apagar arquivo ou memória) só acontece com a trava confirmada logo antes, na conexão dela; se a conexão se perdeu até o
 * fim, a resposta é erro, e nada é gravado como apagado. Vale para todos os lugares que apagam num terceiro. Sem banco nem rede.
 */
const scope = { tenantId: 't', companyId: 'c' };
type Sinal = 'responde' | 'cai' | 'cala';
/** Conexão de mentira: cada confirmação recebe a resposta da vez. */
const conexao = (...sinais: Sinal[]) => ({
  query: () => {
    const sinal = sinais.shift() ?? 'responde';
    return sinal === 'responde' ? Promise.resolve({ rows: [] }) : sinal === 'cai' ? Promise.reject(new Error('conexão perdida')) : new Promise(() => undefined);
  },
}) as unknown as PoolClient;

afterEach(() => { vi.useRealTimers(); });

describe('a trava confirmada na própria conexão', () => {
  it.each([
    [['responde', 'responde'], 'feito', 1], [['cai'], 'HELD_LOCK_LOST', 0], [['cala'], 'HELD_LOCK_LOST', 0], [['responde', 'cai'], 'HELD_LOCK_LOST', 1], [['responde', 'cala'], 'HELD_LOCK_LOST', 1],
  ] as Array<[Sinal[], string, number]>)('%j: responde %s e faz %i vez(es)', async (sinais, resposta, vezes) => {
    vi.useFakeTimers();
    const apagar = vi.fn(async () => 'feito');
    const fim = whileHeld(conexao(...sinais), (whileLocked) => whileLocked(apagar)).catch((error: { code?: string }) => error.code);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(await fim).toBe(resposta);
    expect(apagar).toHaveBeenCalledTimes(vezes);
  });

  it('perdida uma vez, nada mais é feito, mesmo que a conexão volte a responder', async () => {
    const apagar = vi.fn(async () => 'feito');
    await whileHeld(conexao('cai'), async (whileLocked) => {
      for (let vez = 0; vez < 3; vez += 1) await expect(whileLocked(apagar)).rejects.toBeInstanceOf(HeldLockLostError);
    });
    expect(apagar).not.toHaveBeenCalled();
  });
});

describe('quem apaga num terceiro', () => {
  const agora = new Date();
  type Caso = { apagados: unknown[]; gravados: unknown[]; rodar(whileLocked: WhileLocked): Promise<unknown> };
  const memoria = (apagados: unknown[]) => ({
    getConfig: () => ({ enabled: true }),
    deleteDocuments: async (_tenant: string, module: string) => { apagados.push(module); },
    deleteWhere: async (module: string) => { apagados.push(module); return 1; },
  });
  const casos: Record<string, () => Caso> = {
    arquivo: () => {
      const [apagados, gravados]: [unknown[], unknown[]] = [[], []];
      const arquivo = { id: 'a', ...scope, objectKey: 'k', status: 'ready', filename: 'f', createdAt: agora };
      const service = new AssetService({ findById: async () => arquivo, markDeleted: async () => { gravados.push('a'); return arquivo; } } as never, { deleteObject: async (key: string) => { apagados.push(key); } } as never);
      return { apagados, gravados, rodar: (whileLocked) => service.remove({ ...scope, id: 'a', actorId: 'dona', requestId: 'r', whileLocked }) };
    },
    documento: () => {
      const [apagados, gravados]: [unknown[], unknown[]] = [[], []];
      const documento = { id: 'd', ...scope, objectKey: 'k', status: 'ready', uploadSessionId: 'u' };
      const service = new DocumentService({ findDocument: async () => documento, markDocumentDeleted: async () => { gravados.push('d'); return documento; } } as never, { deleteObject: async (key: string) => { apagados.push(key); } } as never, 'segredo-sintetico-de-teste-com-32-letras');
      return { apagados, gravados, rodar: (whileLocked) => service.deleteDocument({ ...scope, documentId: 'd', actorId: 'dona', requestId: 'r', whileLocked }) };
    },
    memoria: () => {
      const apagados: unknown[] = [];
      const ports = conversationErasePorts({ aiMemory: memoria(apagados), assets: {} } as unknown as FastifyInstance);
      return { apagados, gravados: [], rodar: (whileLocked) => ports.forgetMemory({ scope, messageIds: ['m'], customerId: 'p', whileLocked }) };
    },
    midia: () => {
      const [apagados, gravados]: [unknown[], unknown[]] = [[], []];
      const ordem = '0190c0de-0000-7000-8000-0000000000a1';
      const item = { attachmentId: 'x', orderId: ordem, kind: 'foto' as const, objectKey: `service-orders/t/c/${ordem}/x.jpg`, closedAt: agora.toISOString(), dueOn: '2026-01-01' };
      return { apagados, gravados, rodar: async (whileLocked) => {
        const report = await purgeExpiredMedia({
          due: async () => [item], storage: { deleteObject: async (key) => { apagados.push(key); } }, whileDue: async (_scope, _today, _id, _actor, act) => act(whileLocked),
          transaction: (_scope, work) => work(null), markPurged: async () => { gravados.push('x'); return true; }, audit: async () => undefined,
        }, scope, '2027-01-02');
        if (report.failed > 0) throw Object.assign(new Error('falhou'), { code: report.codes[0] });
        return report;
      } };
    },
    tarefa: () => {
      const [apagados, gravados]: [unknown[], unknown[]] = [[], []];
      const row = { id: 'tarefa-1', request_id: null, message_ids: ['m'], customer_id: 'p', memory_pending: true, file_ids: ['arquivo-1'], attempts: 1, response: null, legal_basis: null, created_by: 'dona' };
      const tx = { execute: async () => ({ rows: [row] }) };
      return { apagados, gravados, rodar: async (whileLocked) => {
        const database = {
          withTenantScope: async (_scope: unknown, work: (inner: typeof tx) => Promise<unknown>) => work(tx),
          withTenantScopeThen: async (_scope: unknown, decide: (inner: typeof tx, hold: unknown) => Promise<unknown>, act: (decided: unknown, whileLocked: WhileLocked) => unknown) =>
            act(await decide(tx, async () => undefined), whileLocked),
        } as unknown as DatabaseService;
        const falhas: Array<{ errorCode?: string }> = [];
        const apagar = async (input: { whileLocked: WhileLocked }) => { await input.whileLocked(async () => { apagados.push('x'); }); throw new Error('parar aqui'); };
        await new PrivacyEraseJobs(database, { memoryEnabled: () => true, forgetMemory: apagar, removeFile: apagar }, { onError: (falha) => { falhas.push(falha as never); } }).runWithoutRequest(scope);
        if (falhas[0]?.errorCode) throw Object.assign(new Error('falhou'), { code: falhas[0].errorCode });
        return falhas;
      } };
    },
  };
  const perder = async () => { throw new HeldLockLostError(); };

  it.each(Object.keys(casos))('%s: sem confirmar, nada é apagado; perdida no meio, é erro e nada é gravado como apagado; confirmada, apaga', async (nome) => {
    const antes = casos[nome]!();
    await expect(antes.rodar(perder)).rejects.toMatchObject({ code: 'HELD_LOCK_LOST' });
    expect([antes.apagados, antes.gravados]).toEqual([[], []]);

    const durante = casos[nome]!();
    await expect(durante.rodar(async (action) => { await action(); return perder(); })).rejects.toMatchObject({ code: 'HELD_LOCK_LOST' });
    expect(durante.gravados).toEqual([]);

    const certa = casos[nome]!();
    await certa.rodar(withoutLock);
    expect(certa.apagados.length).toBeGreaterThan(0);
  });

  it('memória: a trava só é solta depois que todos os módulos pararam, mesmo com um deles em erro, e o erro aparece', async () => {
    let solta = false;
    const [apagando, depois]: [Set<string>, string[]] = [new Set(), []];
    const memory = { getConfig: () => ({ enabled: true }), deleteDocuments: async (_tenant: string, module: string) => {
      if (solta) depois.push(module);
      apagando.add(module);
      await new Promise((done) => { setTimeout(done, 5); });
      if (module === MEMORY_MODULES[0]) throw new Error('módulo fora do ar');
    } } as unknown as Parameters<typeof forgetMessageMemory>[0];
    const mensagens = Array.from({ length: 500 }, (_, index) => `m${index}`);
    await expect(whileHeld(conexao(), (whileLocked) => forgetMessageMemory(memory, 't', mensagens, undefined, whileLocked))).rejects.toThrow('módulo fora do ar');
    solta = true;
    await new Promise((done) => { setTimeout(done, 200); });
    expect(depois).toEqual([]);
    expect([...apagando].sort()).toEqual([...MEMORY_MODULES].sort());
  });

  it('memória: a trava é confirmada uma vez por etapa, e não uma vez por módulo', async () => {
    const consultas = vi.fn(async () => ({ rows: [] }));
    const porModulo = new Map<string, number>();
    const contar = async (module: string) => { porModulo.set(module, (porModulo.get(module) ?? 0) + 1); };
    const memory = { getConfig: () => ({ enabled: true }), deleteDocuments: async (_tenant: string, module: string) => contar(module), deleteWhere: async (module: string) => { await contar(module); return 1; } };
    const ports = conversationErasePorts({ aiMemory: memory, assets: {} } as unknown as FastifyInstance);
    const messageIds = Array.from({ length: 500 }, (_, index) => `m${index}`);
    await whileHeld({ query: consultas } as unknown as PoolClient, (whileLocked) => ports.forgetMemory({ scope, messageIds, customerId: 'p', whileLocked }));
    // Todos os módulos, todas as etapas: as seis de mensagens e a da pessoa.
    expect([...porModulo].sort()).toEqual([...MEMORY_MODULES].sort().map((module) => [module, 7]));
    expect(consultas).toHaveBeenCalledTimes(7 * 2);
  });

  it('a rota que apaga arquivo ou documento entrega a confirmação a quem apaga', () => {
    for (const [path, erase] of [['public-assets', 'eraseAssetUnlessHeld'], ['public-documents', 'eraseDocumentUnlessHeld']] as const) {
      const code = readFileSync(new URL(`../api/src/plugins/${path}.ts`, import.meta.url), 'utf8');
      const calls = code.split(`${erase}(`).slice(1).map((call) => call.slice(0, 250));
      expect(calls.length, path).toBeGreaterThan(0);
      for (const call of calls) expect(call, path).toMatch(/\(whileLocked\) => .*, whileLocked \}\)/u);
    }
  });
});

it('o pedido de apagar ao armazenamento tem prazo menor do que o banco leva para soltar a trava de quem ficou calado', async () => {
  const prazo = vi.spyOn(AbortSignal, 'timeout');
  const opcoes: unknown[] = [];
  const adapter = new S3StorageAdapter(createStorageConnectionConfig(ConfigService.fromEnv(validEnv()).env), { send: async (_command: unknown, options: unknown) => { opcoes.push(options); return {}; }, destroy: () => undefined } as never);
  await adapter.deleteObject('b', 'k');
  expect(opcoes).toEqual([{ abortSignal: expect.any(AbortSignal) }]);
  expect(prazo.mock.calls[0]![0]).toBeLessThan(HELD_IDLE_MS);
});
