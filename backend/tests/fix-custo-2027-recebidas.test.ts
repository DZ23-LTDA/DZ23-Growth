import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { InMemoryFinancePartyReader } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository, defaultCategoryId } from '../api/src/finance/setup/index.js';
import { FiscalArchiveService, inMemoryFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { FiscalReceivedService, ReceivedPayableService, inMemoryFiscalReceivedBackend, inMemoryReceivedPayableBackend } from '../api/src/fiscal/received/index.js';
import { PURCHASE_SCOPE, P } from './helpers/purchase-fixtures.js';
import { confirmedReceipt, payableFixture } from './helpers/purchase-payable-fixtures.js';
import { EMITTER_CNPJ } from './helpers/purchase-xml-entry-fixtures.js';
import { MemoryArchiveStorage, SIMULATOR_MARK } from './helpers/fiscal-archive-fakes.js';
import { FakeReceivedClient, MATRIZ_CNPJ, fakeReceivedSource, receivedItem } from './helpers/fiscal-received-fakes.js';
import { chaveNota, notaXml } from './helpers/nfe-reforma-fixtures.js';

import type { FiscalReceivedFact } from '../api/src/accounting-events/fiscal.events.js';
import type { ReceivedPayableContext } from '../api/src/fiscal/received/index.js';
import type { Nota } from './helpers/nfe-reforma-fixtures.js';

/*
 * FIX-CUSTO-2027 (R-F6-35): os outros caminhos que usavam o total da nota (vNF) — a captura da nota recebida e o evento contábil dela, a
 * conta a pagar lançada pela tela de notas recebidas e a conta de quem liga a nota a um recebimento manual. Nota de 2027: 1.086,10
 * (1.000,00 + CBS 85,28 + IBS 0,82); nota de 2026: 1.000,00. Dados SINTETICOS.
 */
const nota = (over: Partial<Nota> = {}): Nota => ({
  accessKey: chaveNota(1), dhEmi: '2027-03-05T10:00:00-03:00', itens: [{ code: 'A', vProd: '1000.00', vICMS: '180.00', vCBS: '85.28', vIBS: '0.82' }],
  totais: { vProd: '1000.00', vNF: '1000.00', vCBS: '85.28', vIBS: '0.82', vNFTot: '1086.10' }, ...over,
});
const NOTA_2026 = nota({ accessKey: chaveNota(9, '2612'), dhEmi: '2026-12-31T22:00:00-03:00' });

/** A nota como o emissor simulado a entrega ao arquivo fiscal: ambiente 2, marca do simulador e protocolo. */
const comoGuardada = (key: string, xml: Uint8Array): Uint8Array => new TextEncoder().encode(new TextDecoder().decode(xml)
  .replace('<tpAmb>1</tpAmb>', '<tpAmb>2</tpAmb>').replace('<infCpl>', `<infCpl>${SIMULATOR_MARK} `)
  .replace('</NFe></nfeProc>', `</NFe><protNFe versao="4.00"><infProt><tpAmb>2</tpAmb><chNFe>${key}</chNFe><nProt>900000000000001</nProt><cStat>100</cStat></infProt></protNFe></nfeProc>`));

describe('FIX-CUSTO-2027: conta a pagar pela tela de notas recebidas', () => {
  async function cenario(note: Nota, options: { xml?: boolean; issuedAt?: string; amountDue?: { source: 'vnftot'; cents: number } } = {}) {
    const now = () => new Date('2027-03-20T15:00:00Z');
    const setup = new InMemoryFinanceSetupRepository({ now });
    const backend = inMemoryReceivedPayableBackend({ ledger: new InMemoryFinanceLedgerRepository({ setup, now }), setup, parties: new InMemoryFinancePartyReader(), now });
    const service = new ReceivedPayableService({ backend, now });
    const scope = { tenantId: randomUUID(), companyId: randomUUID() };
    const ctx: ReceivedPayableContext = { ...scope, actorId: 'comprador-SINTETICO', access: 'system', audit: async () => undefined };
    await setup.provisionDefaults(scope);
    const id = randomUUID();
    backend.memory.addReceived(scope, { id, model: 'nfe', accessKey: note.accessKey, issuerCnpj: EMITTER_CNPJ, issuerName: 'Fornecedor SINTETICO Ltda', totalCents: 100_000,
      issuedAt: options.issuedAt ?? '2027-03-05T13:00:00.000Z', providerStatus: 'autorizada', manifestationStatus: 'ciencia', payableDocumentId: null, environment: 'producao',
      ...(options.amountDue ? { amountDue: options.amountDue } : {}) });
    if (options.xml !== false) backend.memory.addXml(scope, id, notaXml(note));
    const lancar = (extra: Record<string, unknown> = {}) => service.createPayable(ctx, id, { categoryId: defaultCategoryId(scope, 'fornecedores_insumos'), idempotencyKey: 'conta-2027-SINTETICO-01', ...extra });
    return { service, ctx, id, lancar };
  }

  it('nota de 2027: sugere e lança 1.086,10 (vNFTot); a de 2026 continua em 1.000,00', async () => {
    const nova = await cenario(nota());
    expect(await nova.service.suggestPayable(nova.ctx, nova.id)).toMatchObject({ totalCents: 108_610, installments: [{ amountCents: 108_610 }], warnings: [] });
    expect((await nova.lancar()).payable.totalCents).toBe(108_610);
    const antiga = await cenario(NOTA_2026, { issuedAt: '2027-03-01T01:00:00.000Z' });
    expect((await antiga.lancar()).payable.totalCents).toBe(100_000);
  });

  it.each(['2027-01-04', '2027-02-28'])('nota de %s: sugere e lança o total da nota, com ou sem o XML guardado', async (dia) => {
    for (const xml of [true, false]) {
      const f = await cenario(nota({ dhEmi: `${dia}T10:00:00-03:00` }), { xml, issuedAt: `${dia}T13:00:00.000Z` });
      expect(await f.service.suggestPayable(f.ctx, f.id)).toMatchObject({ totalCents: 100_000, installments: [{ amountCents: 100_000 }] });
      expect((await f.lancar()).payable.totalCents).toBe(100_000);
    }
  });

  it('sem vNFTot: valor calculado, com aviso para conferir', async () => {
    const semTotal = await cenario({ ...nota(), totais: { vProd: '1000.00', vNF: '1000.00', vCBS: '85.28', vIBS: '0.82' } });
    const suggestion = await semTotal.service.suggestPayable(semTotal.ctx, semTotal.id);
    expect(suggestion.totalCents).toBe(108_610);
    expect(suggestion.warnings.join(' ')).toContain('calculado');
    expect((await semTotal.lancar()).payable.totalCents).toBe(108_610);
  });

  it('parcelas que somam só o vNF pedem o aceite da diferença; nunca entram caladas', async () => {
    const f = await cenario(nota());
    await expect(f.lancar({ installments: [{ dueDate: '2027-04-05', amountCents: 100_000 }] })).rejects.toMatchObject({ code: 'FISCAL_RECEIVED_PAYABLE_INVALID' });
  });

  it('sem o XML: não lança pelo vNF (409); com o valor devido já gravado na captura, lança por ele', async () => {
    const f = await cenario(nota(), { xml: false });
    const suggestion = await f.service.suggestPayable(f.ctx, f.id);
    expect(suggestion).toMatchObject({ totalCents: 0, installments: [] });
    await expect(f.lancar()).rejects.toMatchObject({ code: 'FISCAL_RECEIVED_PAYABLE_TOTAL_UNAVAILABLE', statusCode: 409 });
    const gravado = await cenario(nota(), { xml: false, amountDue: { source: 'vnftot', cents: 108_610 } });
    expect((await gravado.lancar()).payable.totalCents).toBe(108_610);
  });
});

describe('FIX-CUSTO-2027: captura e evento contábil da nota recebida', () => {
  async function capturar(note: Nota, xml: Uint8Array = notaXml(note), issuedAt = '2027-03-05T13:00:00.000Z') {
    const clock = { now: () => new Date('2027-03-20T15:00:00.000Z') };
    const scope = { tenantId: 'tenant-c27', companyId: 'company-c27' };
    const matriz = '11111111-1111-4111-8111-1111111111c7';
    const archiveBackend = inMemoryFiscalArchiveBackend({ issuance: inMemoryFiscalIssuanceBackend(), establishments: {} });
    const backend = inMemoryFiscalReceivedBackend({ establishments: [{ id: matriz, cnpj: MATRIZ_CNPJ, isHeadOffice: true, active: true, ...scope }], archive: archiveBackend.repository });
    const storage = new MemoryArchiveStorage(clock);
    const archive = new FiscalArchiveService({ backend: archiveBackend, storage, clock, received: backend.archivePort });
    const client = new FakeReceivedClient();
    client.page(null, { items: [receivedItem(1, { accessKey: note.accessKey, issuerCnpj: EMITTER_CNPJ, totalCents: 100_000, issuedAt, payloadKind: 'completo', manifestation: 'ciencia' })] });
    client.xml.set(note.accessKey, comoGuardada(note.accessKey, xml));
    const facts: FiscalReceivedFact[] = [];
    const service = new FiscalReceivedService({ backend, source: fakeReceivedSource(client, 'simulacao'), archive, clock,
      accounting: { onReceivedRegistered: async (_tx, _scope, received) => { facts.push(received); return { recorded: true, eventId: null }; } } });
    const ctx = { ...scope, actorId: 'comprador-1', actorKind: 'pessoa' as const, audit: async () => undefined };
    const report = await service.capture(ctx, matriz);
    return { report, facts, view: await service.get(ctx, backend.repository.rows[0]!.id) };
  }

  it('nota de 2027: guarda o valor devido, mostra na nota e o evento contábil sai com 1.086,10', async () => {
    const { report, facts, view } = await capturar(nota());
    expect(report).toMatchObject({ xmlStored: 1, xmlFailed: 0 });
    expect(view).toMatchObject({ totalCents: 100_000, amountDue: { source: 'vnftot', cents: 108_610 } });
    expect(facts.map((fact) => fact.totalCents)).toEqual([108_610]);
  });

  it('nota de 2026: a visão da nota não ganha campo e o evento continua com o total da nota', async () => {
    const { facts, view } = await capturar(NOTA_2026);
    expect(view).not.toHaveProperty('amountDue');
    expect(view).not.toHaveProperty('amountDueRead');
    expect(facts.map((fact) => fact.totalCents)).toEqual([100_000]);
  });

  it('nota de janeiro de 2027: o evento sai com o total da nota, mesmo quando o destaque de CBS não se lê', async () => {
    const janeiro = nota({ dhEmi: '2027-01-04T10:00:00-03:00' });
    const lida = await capturar(janeiro, undefined, '2027-01-04T13:00:00.000Z');
    expect([lida.view.amountDue, lida.facts.map((fact) => fact.totalCents)]).toEqual([undefined, [100_000]]);
    for (const ruim of [(xml: string) => xml.replaceAll('<vCBS>85.28</vCBS>', '<vCBS>85,28</vCBS>'), (xml: string) => xml.replaceAll('infNFe', 'inf')]) {
      const { view, facts } = await capturar(janeiro, new TextEncoder().encode(ruim(new TextDecoder().decode(notaXml(janeiro)))), '2027-01-04T13:00:00.000Z');
      expect([view.amountDue, facts.map((fact) => fact.totalCents)]).toEqual([undefined, [100_000]]);
    }
  });

  it('nota de 2027 com valor ilegível: não inventa valor nem usa o vNF no evento', async () => {
    const ruim = new TextEncoder().encode(new TextDecoder().decode(notaXml(nota())).replaceAll('<vCBS>85.28</vCBS>', '<vCBS>85,28</vCBS>'));
    const { facts, view } = await capturar(nota(), ruim);
    expect(view).not.toHaveProperty('amountDue');
    expect(facts.map((fact) => fact.totalCents)).toEqual([null]);
  });
});

describe('FIX-CUSTO-2027: nota ligada a um recebimento manual sem conta', () => {
  const NOTE = 'e0000000-0000-4000-8000-0000000027aa';
  async function conta(over: Record<string, unknown>) {
    const f = await payableFixture();
    f.addDocument(NOTE, chaveNota(1), null);
    f.notes.add(PURCHASE_SCOPE, { id: NOTE, accessKey: chaveNota(1), model: 'nfe', environment: 'simulacao', status: 'autorizada', manifestationStatus: 'ciencia', emitterCnpj: EMITTER_CNPJ,
      emitterName: 'Fornecedor SINTETICO Ltda', totalCents: 100_000, issuedOn: '2027-03-05', payableDocumentId: null, ...over });
    const ensured = f.effects.payables.ensurePayable(undefined, f.ctx('comprador-1'), confirmedReceipt({ receivedFiscalDocumentId: NOTE, supplierPartyId: P.supplierA }));
    return { f, ensured };
  }

  it('usa o valor devido gravado na captura; sem ele, recusa em vez de lançar pelo vNF', async () => {
    const { f, ensured } = await conta({ amountDue: { source: 'vnftot', cents: 108_610 } });
    await ensured;
    expect((await f.documentsOf('nota_recebida', NOTE))[0]!.document.totalCents).toBe(108_610);
    await expect((await conta({})).ensured).rejects.toMatchObject({ code: 'PURCHASE_PAYABLE_NOTE_TOTAL_UNAVAILABLE', statusCode: 409 });
  });

  it('nota de 2026 (gravada como vnf ou sem leitura) continua pelo total da nota', async () => {
    for (const over of [{ amountDue: { source: 'vnf', cents: null }, issuedOn: '2027-03-01' }, { issuedOn: '2026-12-31' }, { issuedOn: null, accessKey: chaveNota(1, '2612') },
      { issuedOn: '2027-01-04' }, { issuedOn: '2027-02-28' }, { issuedOn: null, accessKey: chaveNota(1, '2701') }]) {
      const { f, ensured } = await conta(over);
      await ensured;
      expect((await f.documentsOf('nota_recebida', NOTE))[0]!.document.totalCents).toBe(100_000);
    }
  });
});
