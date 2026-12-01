import { describe, expect, it } from 'vitest';

import {
  DOCUMENT_SEQUENCE_KINDS,
  DocumentSequenceError,
  DocumentSequenceService,
  InMemoryDocumentSequenceStore,
} from '../api/src/sequences/index.js';

/*
 * F2-A3: numeração de documentos sem buraco (orçamento, pedido, venda, contrato), por empresa e
 * por tipo, em memória (o mesmo contrato do Postgres; a prova no banco real fica em
 * document-sequence.integration.test.ts). O número só "existe" quando a transação do documento
 * confirma: se ela desfaz, o número volta.
 */
const scopeA = { tenantId: 'tenant-a', companyId: 'empresa-a' };
const scopeB = { tenantId: 'tenant-a', companyId: 'empresa-b' };

function setup() {
  const store = new InMemoryDocumentSequenceStore();
  const service = new DocumentSequenceService(store);
  return { store, service };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DocumentSequenceError);
    return (error as DocumentSequenceError).code;
  }
  return 'NO_ERROR';
}

describe('DocumentSequenceService (memória)', () => {
  it('os 4 tipos do plano', () => {
    expect(DOCUMENT_SEQUENCE_KINDS).toEqual(['orcamento', 'pedido', 'venda', 'contrato']);
  });

  it('duas chamadas → 1 e 2', async () => {
    const { store, service } = setup();
    expect(await store.transaction((tx) => service.next(tx, scopeA, 'venda'))).toBe(1);
    expect(await store.transaction((tx) => service.next(tx, scopeA, 'venda'))).toBe(2);
  });

  it('cada empresa e cada tipo tem a sua sequência', async () => {
    const { store, service } = setup();
    await store.transaction(async (tx) => {
      expect(await service.next(tx, scopeA, 'venda')).toBe(1);
      expect(await service.next(tx, scopeA, 'venda')).toBe(2);
      expect(await service.next(tx, scopeA, 'orcamento')).toBe(1);
      expect(await service.next(tx, scopeB, 'venda')).toBe(1);
      expect(await service.next(tx, { tenantId: 'tenant-b', companyId: 'empresa-a' }, 'venda')).toBe(1);
    });
  });

  it('transação desfeita devolve o número: sem buraco', async () => {
    const { store, service } = setup();
    await store.transaction((tx) => service.next(tx, scopeA, 'pedido'));
    await expect(store.transaction(async (tx) => {
      expect(await service.next(tx, scopeA, 'pedido')).toBe(2);
      throw new Error('falha ao gravar o pedido');
    })).rejects.toThrow('falha ao gravar o pedido');
    expect(await store.transaction((tx) => service.next(tx, scopeA, 'pedido'))).toBe(2);
  });

  it('setNext(…, 1) depois de 5 → SEQUENCE_CANNOT_GO_BACK', async () => {
    const { store, service } = setup();
    for (let index = 0; index < 5; index += 1) await store.transaction((tx) => service.next(tx, scopeA, 'venda'));
    expect(await codeOf(store.transaction((tx) => service.setNext(tx, scopeA, 'venda', 1)))).toBe('SEQUENCE_CANNOT_GO_BACK');
    // Repetir o último número emitido também voltaria atrás.
    expect(await codeOf(store.transaction((tx) => service.setNext(tx, scopeA, 'venda', 5)))).toBe('SEQUENCE_CANNOT_GO_BACK');
    expect(await store.transaction((tx) => service.next(tx, scopeA, 'venda'))).toBe(6);
  });

  it('setNext para cima: o próximo número é o informado; igual ao próximo é aceito', async () => {
    const { store, service } = setup();
    await store.transaction((tx) => service.setNext(tx, scopeA, 'contrato', 1001));
    expect(await store.transaction((tx) => service.next(tx, scopeA, 'contrato'))).toBe(1001);
    await store.transaction((tx) => service.setNext(tx, scopeA, 'contrato', 1002));
    expect(await store.transaction((tx) => service.next(tx, scopeA, 'contrato'))).toBe(1002);
  });

  it('setNext desfeito não muda a sequência', async () => {
    const { store, service } = setup();
    await expect(store.transaction(async (tx) => {
      await service.setNext(tx, scopeA, 'orcamento', 500);
      throw new Error('desfaz');
    })).rejects.toThrow('desfaz');
    expect(await store.transaction((tx) => service.next(tx, scopeA, 'orcamento'))).toBe(1);
  });

  it('valores, tipos e escopos inválidos', async () => {
    const { store, service } = setup();
    for (const value of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(await codeOf(store.transaction((tx) => service.setNext(tx, scopeA, 'venda', value)))).toBe('SEQUENCE_INVALID_VALUE');
    }
    const unknownKind = 'nota' as string;
    expect(await codeOf(store.transaction((tx) => service.next(tx, scopeA, unknownKind as 'venda')))).toBe('SEQUENCE_INVALID_KIND');
    expect(await codeOf(store.transaction((tx) => service.next(tx, { tenantId: ' ', companyId: 'empresa-a' }, 'venda')))).toBe('SEQUENCE_SCOPE_REQUIRED');
    expect(await codeOf(store.transaction((tx) => service.next(tx, { tenantId: 'tenant-a', companyId: '' }, 'venda')))).toBe('SEQUENCE_SCOPE_REQUIRED');
  });

  it('transação já encerrada não é aceita', async () => {
    const { store, service } = setup();
    let leaked: Parameters<Parameters<typeof store.transaction>[0]>[0] | undefined;
    await store.transaction(async (tx) => {
      leaked = tx;
    });
    expect(leaked).toBeDefined();
    await expect(service.next(leaked!, scopeA, 'venda')).rejects.toThrow('SEQUENCE_TRANSACTION_CLOSED');
  });
});
