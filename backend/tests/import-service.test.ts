import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { ImportService, inMemoryImportBackend } from '../api/src/imports/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { ImportContext } from '../api/src/imports/index.js';

/*
 * F2-E1: motor da importação sem banco (o Postgres real fica em imports.integration.test.ts):
 * prévia com erro por linha, duplicados na planilha e no cadastro, mapeamento de colunas, gravação
 * idempotente em blocos com o lote nos registros, e "desfazer" que mantém o que já tem venda.
 */
const scope = { tenantId: 'tenant-e1', companyId: 'empresa-a' };
const otherScope = { tenantId: 'tenant-e1', companyId: 'empresa-b' };
const fixture = (name: string) => readFileSync(new URL(`./fixtures/imports/${name}`, import.meta.url));

function setup(options: { failAudit?: (event: AuditEvent) => boolean } = {}) {
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const backend = inMemoryImportBackend({ parties, catalog });
  const service = new ImportService(backend);
  const events: AuditEvent[] = [];
  const context = (actorId = 'user-dono', at = scope): ImportContext<unknown> => ({
    scope: at,
    actorId,
    audit: async (event) => {
      if (options.failAudit?.(event)) throw new Error('trilha fora do ar');
      events.push(event);
    },
  });
  return { parties, catalog, backend, service, events, context };
}

const allow = { canUpdate: () => true, canRemove: () => true };

describe('F2-E1: prévia', () => {
  it('3 válidas, 1 CPF inválido e 1 duplicada na planilha → contagens e "Linha 4, coluna CPF: CPF inválido"', async () => {
    const { service, events, context } = setup();
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'windows-1252.csv', content: fixture('windows-1252.csv') });
    expect(preview.counts).toEqual({ total: 5, valid: 3, invalid: 1, duplicates: 1 });
    expect(preview.detectedSource).toBe('planilha');
    expect(preview.columnMap.map((entry) => [entry.header, entry.field])).toEqual([['Nome', 'name'], ['CPF', 'document'], ['E-mail', 'email'], ['Cidade', 'city']]);
    expect(preview.sampleErrors[0]).toContain('Linha 4, coluna CPF: CPF inválido');
    expect(preview.sampleErrors[1]).toContain('Linha 6, coluna CPF:');
    expect(preview.sampleErrors[1]).toContain('linha 2');
    expect(events.map((event) => [event.action, event.resource, event.recordId])).toEqual([['import.preview', 'data_imports', preview.batchId]]);
    expect(events[0]!.after).toMatchObject({ target: 'clientes', total: 5, valid: 3, invalid: 1, duplicates: 1 });

    const rows = await service.rows(scope, preview.batchId, { page: 1, pageSize: 50 });
    expect(rows.items.map((row) => [row.rowNumber, row.status])).toEqual([[2, 'valida'], [3, 'valida'], [4, 'invalida'], [5, 'valida'], [6, 'duplicada']]);
    expect(rows.items[0]!.normalized).toMatchObject({ name: 'João da Silva Sintético', kind: 'pf', document: { kind: 'cpf', value: '27182800772' } });
    const invalid = await service.rows(scope, preview.batchId, { status: 'invalida', page: 1, pageSize: 50 });
    expect(invalid.total).toBe(1);
  });

  it('modelo DZ23 em UTF-8: fonte "dz23", todas válidas, documento e IE conferidos, dinheiro em centavos', async () => {
    const { service, context } = setup();
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'clientes-dz23.csv', content: fixture('clientes-dz23.csv') });
    expect(preview.detectedSource).toBe('dz23');
    expect(preview.counts).toEqual({ total: 3, valid: 3, invalid: 0, duplicates: 0 });
    const rows = await service.rows(scope, preview.batchId, { page: 1, pageSize: 50 });
    expect(rows.items[0]!.normalized).toMatchObject({
      kind: 'pf', document: { kind: 'cpf', value: '27182800691' }, birthDate: '1990-03-15', creditLimitCents: 150000, paymentTermsDays: 30,
      tags: ['vip', 'varejo'], addresses: [{ postalCode: '01001000', city: 'São Paulo', state: 'SP' }],
    });
    expect(rows.items[1]!.normalized).toMatchObject({ kind: 'pj', document: { kind: 'cnpj', value: '31415010000111' }, stateRegistration: 'ISENTO', stateRegistrationUf: 'SP' });
    expect(rows.items[2]!.normalized).toMatchObject({ name: 'Pedro "Pé" Sintético' });
  });

  it('CPF já cadastrado na empresa conta como duplicado; em outra empresa não', async () => {
    const { service, parties, context } = setup();
    await parties.create({}, scope, { kind: 'pf', roles: ['supplier'], name: 'Já existe', document: { kind: 'cpf', value: '27182800853' } }, 'user-outro');
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    expect(preview.counts).toEqual({ total: 5, valid: 2, invalid: 1, duplicates: 2 });
    expect(preview.sampleErrors.join('\n')).toContain('Linha 3, coluna CPF: Já existe um cadastro com este CPF');
    const elsewhere = await service.preview(context('user-dono', otherScope), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    expect(elsewhere.counts.duplicates).toBe(1);
  });

  it('produtos em XLSX: preço em centavos, NCM só dígitos; fórmula é recusada na linha (nunca calculada)', async () => {
    const { service, context } = setup();
    const preview = await service.preview(context(), { target: 'produtos', fileName: 'produtos.xlsx', content: fixture('produtos-dz23.xlsx') });
    expect(preview.detectedSource).toBe('dz23');
    expect(preview.counts).toEqual({ total: 3, valid: 2, invalid: 1, duplicates: 0 });
    expect(preview.sampleErrors[0]).toBe('Linha 4, coluna Preço de venda: fórmula não é aceita. Digite o valor no lugar da fórmula e envie de novo.');
    const rows = await service.rows(scope, preview.batchId, { status: 'valida', page: 1, pageSize: 50 });
    expect(rows.items.map((row) => row.normalized)).toMatchObject([
      { type: 'produto', name: 'Shampoo Sintético 300 ml', sku: 'SHAMP-300', unit: 'UN', salePriceCents: 3990, costPriceCents: 1850, fiscal: { ncm: '33051000', origin: 0 } },
      { type: 'produto', sku: 'POM-01', salePriceCents: 4550, costPriceCents: 2000, fiscal: { ncm: '33059000', origin: 0 } },
    ]);
  });

  it('valor ambíguo "1.230" pede o formato; preço negativo e SKU repetido na planilha são erros da linha', async () => {
    const { service, context } = setup();
    const csv = 'Nome;Código (SKU);Preço de venda\nA;SKU-A;1.230\nB;SKU-B;-5,00\nC;sku-a;1,00\n';
    const preview = await service.preview(context(), { target: 'produtos', fileName: 'p.csv', content: Buffer.from(csv) });
    // FIX9: a linha 2 (inválida) não reserva o SKU; a linha 4 é a primeira válida com SKU-A e entra.
    expect(preview.counts).toEqual({ total: 3, valid: 1, invalid: 2, duplicates: 0 });
    expect(preview.sampleErrors[0]).toContain('Linha 2, coluna Preço de venda: valor ambíguo');
    expect(preview.sampleErrors[1]).toContain('Linha 3, coluna Preço de venda:');
    expect(preview.sampleErrors).toHaveLength(2);
  });

  it('FIX9: linha inválida não reserva a chave; a primeira válida com a mesma chave entra e a seguinte é a duplicada', async () => {
    const { service, parties, context } = setup();
    const csv = [
      'Nome;CPF;E-mail;Cidade',
      'Ana Rascunho;27182800853;isto-nao-e-email;Natal', // linha 2: inválida (e-mail) com o CPF da Ana
      'Ana Sintética;27182800853;ana@exemplo.test;Natal', // linha 3: válida, mesmo CPF → deve entrar
      'Ana Repetida;27182800853;ana2@exemplo.test;Natal', // linha 4: válida, repete a linha 3 → duplicada
    ].join('\n');
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'x.csv', content: Buffer.from(csv) });
    expect(preview.counts).toEqual({ total: 3, valid: 1, invalid: 1, duplicates: 1 });
    const rows = await service.rows(scope, preview.batchId, { page: 1, pageSize: 50 });
    expect(rows.items.map((row) => [row.rowNumber, row.status])).toEqual([[2, 'invalida'], [3, 'valida'], [4, 'duplicada']]);
    const duplicate = rows.items.find((row) => row.rowNumber === 4)!;
    expect(duplicate.errors.find((error) => error.code === 'duplicate_sheet')?.message).toContain('linha 3');

    const result = await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-fix9-0001', ...allow });
    expect(result).toMatchObject({ created: 1, failed: 0 });
    const list = await parties.list(scope, { roles: ['customer'], page: 1, pageSize: 50 });
    expect(list.items.map((party) => party.name)).toEqual(['Ana Sintética']);
  });

  it('coluna obrigatória ausente: a prévia sai, todas inválidas, com a próxima ação (ajustar o mapeamento)', async () => {
    const { service, context } = setup();
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'x.csv', content: Buffer.from('Apelido;Cidade\nZé;Natal\n') });
    expect(preview.counts).toEqual({ total: 1, valid: 0, invalid: 1, duplicates: 0 });
    expect(preview.sampleErrors[0]).toBe('Linha 2: falta a coluna Nome. Ajuste o mapeamento das colunas ou use o modelo do DZ23.');
  });

  it('falha da auditoria desfaz a prévia (nada gravado)', async () => {
    const { service, backend, context } = setup({ failAudit: (event) => event.action === 'import.preview' });
    await expect(service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') })).rejects.toThrow('trilha fora do ar');
    expect(backend.repository.snapshot().batches).toEqual([]);
    expect(backend.repository.snapshot().rows).toEqual([]);
  });
});

describe('F2-FIX9: gravar de novo com a mesma chave', () => {
  it('lote que falhou num bloco: repetir a MESMA chave tenta o que faltou (não devolve o resultado velho)', async () => {
    const { service, backend, parties, context } = setup();
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    const original = backend.repository.updateRows.bind(backend.repository);
    let failOnce = true;
    backend.repository.updateRows = async (...args: Parameters<typeof original>) => {
      if (failOnce) {
        failOnce = false;
        throw Object.assign(new Error('banco fora do ar'), { code: 'IMPORT_BLOCK_FAILED' });
      }
      return original(...args);
    };
    const failed = await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-fix9-retry', ...allow });
    expect(failed).toMatchObject({ status: 'falhou', created: 0, replayed: false });
    const retried = await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-fix9-retry', ...allow });
    expect(retried).toMatchObject({ status: 'concluida', created: 3, failed: 0, replayed: false });
    expect((await parties.list(scope, { roles: ['customer'], page: 1, pageSize: 50 })).total).toBe(3);
    // Concluída: aí sim a mesma chave devolve o mesmo resultado.
    const again = await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-fix9-retry', ...allow });
    expect(again).toMatchObject({ status: 'concluida', created: 3, replayed: true });
  });

  it('processo caiu depois do último bloco (lote preso em "processando" sem linha pendente): repetir fecha o lote', async () => {
    const { service, backend, context } = setup();
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    const original = backend.repository.updateBatch.bind(backend.repository);
    let crash = true;
    backend.repository.updateBatch = async (...args: Parameters<typeof original>) => {
      const patch = args[3] as { commitResult?: unknown };
      if (crash && patch.commitResult) {
        crash = false;
        throw new Error('processo caiu');
      }
      return original(...args);
    };
    await expect(service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-fix9-crash', ...allow })).rejects.toThrow('processo caiu');
    expect((await backend.repository.getBatch(scope, preview.batchId))?.status).toBe('processando');
    const later = new ImportService(backend, { now: () => Date.now() + 10 * 60 * 1000 });
    const resumed = await later.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-fix9-crash', ...allow });
    expect(resumed).toMatchObject({ status: 'concluida', created: 3, skipped: 1, replayed: false });
    expect((await backend.repository.getBatch(scope, preview.batchId))?.status).toBe('concluida');
  });
});

describe('F2-E1: mapeamento', () => {
  it('trocar o mapeamento revalida as linhas; campo repetido ou desconhecido → IMPORT_MAPPING_INVALID', async () => {
    const { service, events, context } = setup();
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    const remapped = await service.updateMapping(context(), preview.batchId, [
      { column: 0, field: 'name' }, { column: 1, field: null }, { column: 2, field: 'email' }, { column: 3, field: 'city' },
    ]);
    expect(remapped.counts).toEqual({ total: 5, valid: 5, invalid: 0, duplicates: 0 });
    expect(events.map((event) => event.action)).toEqual(['import.preview', 'import.mapping']);
    await expect(service.updateMapping(context(), preview.batchId, [{ column: 0, field: 'name' }, { column: 2, field: 'name' }]))
      .rejects.toMatchObject({ code: 'IMPORT_MAPPING_INVALID', statusCode: 422 });
    await expect(service.updateMapping(context(), preview.batchId, [{ column: 0, field: 'senha' }]))
      .rejects.toMatchObject({ code: 'IMPORT_MAPPING_INVALID' });
    await expect(service.updateMapping(context(), preview.batchId, [{ column: 9, field: 'phone' }]))
      .rejects.toMatchObject({ code: 'IMPORT_MAPPING_INVALID' });
  });
});

describe('F2-E1: gravar o lote', () => {
  it('cria só as válidas, com o lote no registro; repetir com a mesma chave não duplica', async () => {
    const { service, parties, events, context } = setup();
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    const first = await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-0001', ...allow });
    expect(first).toMatchObject({ status: 'concluida', created: 3, updated: 0, skipped: 1, failed: 0, replayed: false });
    const again = await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-0001', ...allow });
    expect(again).toMatchObject({ status: 'concluida', created: 3, updated: 0, skipped: 1, replayed: true });

    const list = await parties.list(scope, { roles: ['customer'], page: 1, pageSize: 50 });
    expect(list.total).toBe(3);
    expect(list.items.every((party) => party.importBatchId === preview.batchId && party.ownerId === 'user-dono' && party.roles.join() === 'customer')).toBe(true);
    expect(events.map((event) => event.action)).toEqual(['import.preview', 'import.commit']);
    expect(events[1]!.after).toMatchObject({ created: 3, updated: 0, skipped: 1, duplicateMode: 'pular' });

    const rows = await service.rows(scope, preview.batchId, { page: 1, pageSize: 50 });
    expect(rows.items.map((row) => row.status)).toEqual(['criada', 'criada', 'invalida', 'criada', 'pulada']);
    expect(rows.items[0]!.recordId).toBe(list.items.find((party) => party.document?.value === '27182800772')!.id);

    await expect(service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-0002', ...allow }))
      .rejects.toMatchObject({ code: 'IMPORT_ALREADY_COMMITTED', statusCode: 409 });
    await expect(service.updateMapping(context(), preview.batchId, [{ column: 0, field: 'name' }]))
      .rejects.toMatchObject({ code: 'IMPORT_MAPPING_LOCKED', statusCode: 409 });
  });

  it('dois envios simultâneos com a mesma chave: um só lote gravado', async () => {
    const { service, parties, context } = setup();
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    const results = await Promise.allSettled([1, 2, 3].map(() => service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-corrida', ...allow })));
    for (const result of results) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'IMPORT_IN_PROGRESS', statusCode: 409 });
    }
    expect(results.some((result) => result.status === 'fulfilled')).toBe(true);
    expect((await parties.list(scope, { page: 1, pageSize: 50 })).total).toBe(3);
  });

  it('duplicado no cadastro: "pular" não mexe; "atualizar" completa e acrescenta o papel, respeitando a permissão', async () => {
    const { service, parties, context } = setup();
    const existing = await parties.create({}, scope, { kind: 'pf', roles: ['supplier'], name: 'Ana Antiga', document: { kind: 'cpf', value: '27182800853' } }, 'user-outro');
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    const denied = await service.commit(context(), preview.batchId, { duplicateMode: 'atualizar', idempotencyKey: 'chave-e1-negada', canUpdate: () => false, canRemove: () => true });
    expect(denied).toMatchObject({ created: 2, updated: 0, skipped: 2 });
    expect((await parties.get(scope, existing.id))!.name).toBe('Ana Antiga');

    const second = await service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    const updated = await service.commit(context(), second.batchId, { duplicateMode: 'atualizar', idempotencyKey: 'chave-e1-atualiza', ...allow });
    expect(updated).toMatchObject({ created: 0, updated: 3, skipped: 1 });
    const after = (await parties.get(scope, existing.id))!;
    expect(after.name).toBe('Ana Sintética');
    expect(after.roles).toEqual(['customer', 'supplier']);
    expect(after.email).toBe('ana@exemplo.test');
    expect(after.ownerId).toBe('user-outro');
  });

  it('nenhuma linha válida → IMPORT_NOTHING_TO_COMMIT; lote inexistente ou de outra empresa → 404', async () => {
    const { service, context } = setup();
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'x.csv', content: Buffer.from('Apelido\nZé\n') });
    await expect(service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-vazia', ...allow }))
      .rejects.toMatchObject({ code: 'IMPORT_NOTHING_TO_COMMIT', statusCode: 422 });
    await expect(service.commit(context('user-dono', otherScope), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-outra', ...allow }))
      .rejects.toMatchObject({ code: 'IMPORT_BATCH_NOT_FOUND', statusCode: 404 });
    await expect(service.get(otherScope, preview.batchId)).rejects.toMatchObject({ code: 'IMPORT_BATCH_NOT_FOUND' });
  });

  it('produtos: cria no catálogo com o lote; SKU que passou a existir entre a prévia e a gravação é pulado', async () => {
    const { service, catalog, context } = setup();
    const preview = await service.preview(context(), { target: 'produtos', fileName: 'p.xlsx', content: fixture('produtos-dz23.xlsx') });
    await catalog.transaction((tx) => catalog.create(tx, scope, { type: 'produto', format: 'simples', name: 'Pomada antiga', sku: 'pom-01', unit: 'UN', salePriceCents: 100 }, 'user-outro'));
    const result = await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-produtos', ...allow });
    expect(result).toMatchObject({ created: 1, skipped: 1, updated: 0 });
    const items = await catalog.list(scope, { page: 1, pageSize: 50 });
    const shampoo = items.items.find((item) => item.sku === 'SHAMP-300')!;
    expect(shampoo).toMatchObject({ type: 'produto', salePriceCents: 3990, costPriceCents: 1850, importBatchId: preview.batchId, fiscal: { ncm: '33051000', origin: 0 } });
  });

  it('serviços: o tipo do item é serviço e o código da LC 116 entra no fiscal', async () => {
    const { service, catalog, context } = setup();
    const csv = 'Nome;Código (SKU);Preço de venda;Código do serviço (LC 116)\nCorte;CORTE-1;60,00;06.01\n';
    const preview = await service.preview(context(), { target: 'servicos', fileName: 's.csv', content: Buffer.from(csv) });
    expect(preview.counts.valid).toBe(1);
    await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-servicos', ...allow });
    const items = await catalog.list(scope, { page: 1, pageSize: 50 });
    expect(items.items[0]).toMatchObject({ type: 'servico', sku: 'CORTE-1', salePriceCents: 6000, fiscal: { serviceCodeLc116: '06.01' } });
  });
});

describe('F2-E1: desfazer', () => {
  it('remove os criados pelo lote e mantém o que já tem venda; repetir devolve o mesmo resultado', async () => {
    const { service, parties, events, context } = setup();
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-desfaz', ...allow });
    const created = (await service.rows(scope, preview.batchId, { status: 'criada', page: 1, pageSize: 50 })).items;
    parties.setReferenced(scope, created[1]!.recordId!);

    const undo = await service.undo(context(), preview.batchId, allow);
    expect(undo).toMatchObject({ removed: 2, kept: 1, updatedNotReverted: 0 });
    expect(undo.keptReasons).toEqual([{ rowNumber: created[1]!.rowNumber, recordId: created[1]!.recordId, reason: 'EM_USO', message: 'Já tem venda, contrato ou oportunidade: ficou no cadastro. Inative se não quiser mais usar.' }]);
    expect((await parties.list(scope, { page: 1, pageSize: 50 })).items.map((party) => party.id)).toEqual([created[1]!.recordId]);
    expect((await service.get(scope, preview.batchId)).status).toBe('desfeita');
    expect(events.map((event) => event.action)).toEqual(['import.preview', 'import.commit', 'import.undo']);
    expect(await service.undo(context(), preview.batchId, allow)).toEqual(undo);
    expect(events).toHaveLength(3);
    await expect(service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-depois', ...allow }))
      .rejects.toMatchObject({ code: 'IMPORT_UNDONE', statusCode: 409 });
  });

  it('sem permissão de excluir o registro: fica, com o motivo; prévia descartada não remove nada', async () => {
    const { service, parties, context } = setup();
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    await service.commit(context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'chave-e1-semperm', ...allow });
    const undo = await service.undo(context(), preview.batchId, { canUpdate: () => true, canRemove: () => false });
    expect(undo).toMatchObject({ removed: 0, kept: 3 });
    expect(undo.keptReasons.every((reason) => reason.reason === 'SEM_PERMISSAO')).toBe(true);
    expect((await parties.list(scope, { page: 1, pageSize: 50 })).total).toBe(3);

    const discarded = await service.preview(context(), { target: 'clientes', fileName: 'w.csv', content: fixture('windows-1252.csv') });
    expect(await service.undo(context(), discarded.batchId, allow)).toMatchObject({ removed: 0, kept: 0 });
    expect((await service.get(scope, discarded.batchId)).status).toBe('desfeita');
  });
});

describe('F2-E1: CSV de erros', () => {
  it('uma linha por linha com problema, com os valores originais; valor com = + - @ sai com apóstrofo', async () => {
    const { service, context } = setup();
    const csv = 'Nome;CPF;Obs\n=HYPERLINK("http://x");12345678900;@SOMA\nOk Sintético;27182800772;+55\n';
    const preview = await service.preview(context(), { target: 'clientes', fileName: 'x.csv', content: Buffer.from(csv) });
    const text = await service.errorsCsv(scope, preview.batchId);
    expect(text.charCodeAt(0)).toBe(0xfeff);
    const lines = text.slice(1).trimEnd().split(String.fromCharCode(13, 10));
    expect(lines[0]).toBe('Linha;Situação;Erros;Nome;CPF;Obs');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(`'=HYPERLINK(""http://x"")`);
    expect(lines[1]).toContain(`'@SOMA`);
    expect(lines[1]).toMatch(/^2;invalida;/u);
  });
});
