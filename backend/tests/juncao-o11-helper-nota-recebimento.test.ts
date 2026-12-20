import { describe, expect, it } from 'vitest';

import { InMemoryPayableNoteStore, inMemoryPayablesBackend } from '../api/src/purchases/payables/index.js';
import { InMemoryXmlEntryRepository } from '../api/src/purchases/xml-entry/index.js';
import { memoryOpenReceiptNote } from './helpers/app.js';
import { PURCHASE_SCOPE } from './helpers/purchase-fixtures.js';
import { EMITTER_CNPJ, KEY_CX12 } from './helpers/purchase-xml-entry-fixtures.js';

/*
 * JUNCAO-O11 (triagem O10, T9): o helper do app de teste perdia a data de emissão da nota (`T12:00:00.000Z` sem o dia: Date.parse
 * dava NaN e a janela de 90 dias do recebimento manual em aberto deixava de valer em memória). Agora a emissão vem inteira e nota
 * sem chave de acesso não consulta a entrada.
 */
describe('JUNCAO-O11 (T9): a nota do recebimento manual em aberto no app de teste', () => {
  it('a emissão vira AAAA-MM-DDT12:00:00.000Z (data válida); sem emissão, null; sem chave, sem entrada', async () => {
    const notes = new InMemoryPayableNoteStore();
    const base = { model: 'nfe' as const, environment: 'simulacao' as const, status: 'autorizada' as const, manifestationStatus: 'ciencia' as const, emitterCnpj: EMITTER_CNPJ,
      emitterName: 'Fornecedor SINTETICO Ltda', totalCents: 12_000, payableDocumentId: null };
    notes.add(PURCHASE_SCOPE, { ...base, id: '11111111-1111-4111-8111-111111111111', accessKey: KEY_CX12, issuedOn: '2026-12-08' });
    notes.add(PURCHASE_SCOPE, { ...base, id: '22222222-2222-4222-8222-222222222222', accessKey: '', issuedOn: null });
    const read = memoryOpenReceiptNote({ ...inMemoryPayablesBackend(), notes }, new InMemoryXmlEntryRepository());
    const dated = await read(PURCHASE_SCOPE, '11111111-1111-4111-8111-111111111111');
    expect(dated).toEqual({ emitterCnpj: EMITTER_CNPJ, issuedAt: '2026-12-08T12:00:00.000Z', entered: false });
    expect(Number.isNaN(Date.parse(dated!.issuedAt!))).toBe(false);
    expect(await read(PURCHASE_SCOPE, '22222222-2222-4222-8222-222222222222')).toEqual({ emitterCnpj: EMITTER_CNPJ, issuedAt: null, entered: false });
    expect(await read(PURCHASE_SCOPE, '33333333-3333-4333-8333-333333333333')).toBeNull();
  });
});
