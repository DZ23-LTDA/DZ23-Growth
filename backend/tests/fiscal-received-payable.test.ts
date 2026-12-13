import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AccessContextError } from '../api/src/access-control/access.service.js';
import { fiscalReceivedPayablesRouteAccess } from '../api/src/access-control/route-inventory/f4-recebidas-a-pagar.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { InMemoryFinancePartyReader } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository, defaultCategoryId } from '../api/src/finance/setup/index.js';
import { ReceivedPayableService, inMemoryReceivedPayableBackend, readPayableInstallments } from '../api/src/fiscal/received/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { FORNECEDOR_A, supplierKey } from './helpers/fiscal-received-fakes.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { ReceivedPayableContext } from '../api/src/fiscal/received/index.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F4-F3 (REQ-F4-014): a nota recebida vira CONTA A PAGAR sugerida com as parcelas do XML (cobr/dup), lançada pelo razão da
 * F3 com a origem `nota_recebida`, uma por nota (409 PAYABLE_ALREADY_CREATED). Fornecedor pelo CNPJ do emitente (inexistente:
 * cadastrado com os dados do XML). Boleto do DDA do mesmo fornecedor e valor: só sugestão de vínculo. Dados SINTETICOS.
 */
const nfeXml = (dups: Array<[string, string, string]>, options: { vNF?: string } = {}) => new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe"><NFe><infNFe Id="NFe${supplierKey(7)}"><emit><CNPJ>${FORNECEDOR_A}</CNPJ><xNome>Fornecedor SINTETICO Ltda</xNome></emit>
<total><ICMSTot><vNF>${options.vNF ?? '1000.00'}</vNF></ICMSTot></total>
<cobr><fat><nFat>7</nFat><vOrig>1000.00</vOrig><vLiq>1000.00</vLiq></fat>${dups.map(([n, d, v]) => `<dup><nDup>${n}</nDup><dVenc>${d}</dVenc><vDup>${v}</vDup></dup>`).join('')}</cobr>
<infAdic><infCpl>SINTETICO</infCpl></infAdic></infNFe></NFe></nfeProc>`);

describe('F4-F3: leitura das parcelas do XML', () => {
  it('lê as duplicatas (número, vencimento, valor em centavos) e ignora o que não é dinheiro', () => {
    expect(readPayableInstallments(nfeXml([['001', '2027-01-10', '600.00'], ['002', '2027-02-10', '400.00']]))).toEqual({
      installments: [{ number: '001', dueDate: '2027-01-10', amountCents: 60_000 }, { number: '002', dueDate: '2027-02-10', amountCents: 40_000 }], valid: true,
    });
    expect(readPayableInstallments(nfeXml([]))).toEqual({ installments: [], valid: true });
    expect(readPayableInstallments(nfeXml([['001', '2027-13-10', '600.00']])).valid).toBe(false);
    expect(readPayableInstallments(nfeXml([['001', '2027-01-10', '6,00']])).valid).toBe(false);
  });
});

function harness() {
  const now = () => new Date('2026-12-20T15:00:00Z');
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  const backend = inMemoryReceivedPayableBackend({ ledger, setup, parties, now });
  const service = new ReceivedPayableService({ backend, now });
  const audit: AuditEvent[] = [];
  const scope = { tenantId: randomUUID(), companyId: randomUUID() };
  const ctx: ReceivedPayableContext = {
    ...scope, actorId: 'comprador-SINTETICO', access: 'system', requestId: 'req-SINTETICO',
    audit: async (event) => { audit.push(event as AuditEvent); },
  };
  async function received(input: { dups?: Array<[string, string, string]>; totalCents?: number; xml?: boolean; manifestation?: 'sem_manifestacao' | 'desconhecimento';
    environment?: 'producao' | 'homologacao' | 'simulacao' } = {}) {
    await setup.provisionDefaults(scope);
    const id = randomUUID();
    backend.memory.addReceived(scope, {
      id, model: 'nfe', accessKey: supplierKey(7), issuerCnpj: FORNECEDOR_A, issuerName: 'Fornecedor SINTETICO Ltda', totalCents: input.totalCents ?? 100_000,
      issuedAt: '2026-12-08T12:00:00.000Z', providerStatus: 'autorizada', manifestationStatus: input.manifestation ?? 'sem_manifestacao', payableDocumentId: null,
      environment: input.environment ?? 'producao',
    });
    if (input.xml !== false) backend.memory.addXml(scope, id, nfeXml(input.dups ?? [['001', '2027-01-10', '600.00'], ['002', '2027-02-10', '400.00']]));
    return id;
  }
  return { setup, ledger, parties, backend, service, ctx, scope, audit, received };
}

describe('F4-F3: nota recebida → conta a pagar sugerida', () => {
  it('duas parcelas do XML viram duas parcelas', async () => {
    const h = harness();
    const id = await h.received();
    const suggestion = await h.service.suggestPayable(h.ctx, id);
    expect(suggestion).toMatchObject({
      receivedId: id, payableDocumentId: null, totalCents: 100_000, competenceDate: '2026-12-08', source: 'xml',
      supplier: { document: FORNECEDOR_A, name: 'Fornecedor SINTETICO Ltda', partyId: null, willCreate: true },
      installments: [{ number: '001', dueDate: '2027-01-10', amountCents: 60_000 }, { number: '002', dueDate: '2027-02-10', amountCents: 40_000 }],
    });
    const created = await h.service.createPayable(h.ctx, id, { categoryId: defaultCategoryId(h.scope, 'fornecedores_insumos'), idempotencyKey: 'conta-pagar-SINTETICO-0001' });
    expect(created.replayed).toBe(false);
    expect(created.payable).toMatchObject({ direction: 'pagar', origin: 'nota_recebida', originRef: id, totalCents: 100_000, competenceDate: '2026-12-08' });
    expect(created.payable.installments.map((row) => [row.dueDate, row.amountCents])).toEqual([['2027-01-10', 60_000], ['2027-02-10', 40_000]]);
    expect(created.payable.partyId).toBe(created.supplier.partyId);
    expect(h.backend.memory.received(h.scope, id)!.payableDocumentId).toBe(created.payable.documentId);
    expect(h.audit.map((event) => event.action)).toEqual(expect.arrayContaining(['finance.document.create', 'fiscal_received.payable.create']));
    // Depois de lançada, a sugestão mostra a conta (a tela esconde o botão).
    expect(await h.service.suggestPayable(h.ctx, id)).toMatchObject({ payableDocumentId: created.payable.documentId });
  });

  it('repetir → 409 PAYABLE_ALREADY_CREATED; a mesma chave e o mesmo corpo devolvem a mesma conta', async () => {
    const h = harness();
    const id = await h.received();
    const body = { categoryId: defaultCategoryId(h.scope, 'fornecedores_insumos'), idempotencyKey: 'conta-pagar-SINTETICO-0002' };
    const first = await h.service.createPayable(h.ctx, id, body);
    const replay = await h.service.createPayable(h.ctx, id, body);
    expect(replay).toMatchObject({ replayed: true, payable: { documentId: first.payable.documentId } });
    await expect(h.service.createPayable(h.ctx, id, { ...body, idempotencyKey: 'conta-pagar-SINTETICO-0003' }))
      .rejects.toMatchObject({ code: 'PAYABLE_ALREADY_CREATED', statusCode: 409, details: { payableDocumentId: first.payable.documentId } });
    const titles = await h.ledger.listTitles(undefined, h.scope, { direction: 'pagar' }, { costCenterIds: 'all', bankAccountIds: 'all' });
    expect(new Set(titles.items.map((row) => row.documentId)).size).toBe(1);
  });

  it('fornecedor achado pelo CNPJ é usado; sem duplicata no XML, uma parcela pelo total na data da emissão', async () => {
    const h = harness();
    const id = await h.received({ dups: [] });
    const partyId = randomUUID();
    h.backend.memory.addSupplier(h.scope, { id: partyId, document: FORNECEDOR_A, name: 'Fornecedor já cadastrado' });
    const suggestion = await h.service.suggestPayable(h.ctx, id);
    expect(suggestion).toMatchObject({ source: 'total', supplier: { partyId, willCreate: false }, installments: [{ number: '1', dueDate: '2026-12-08', amountCents: 100_000 }] });
    const created = await h.service.createPayable(h.ctx, id, { categoryId: defaultCategoryId(h.scope, 'fornecedores_insumos'), idempotencyKey: 'conta-pagar-SINTETICO-0004' });
    expect(created.payable.partyId).toBe(partyId);
  });

  it('parcelas informadas precisam somar o total da sugestão', async () => {
    const h = harness();
    const id = await h.received();
    await expect(h.service.createPayable(h.ctx, id, { categoryId: defaultCategoryId(h.scope, 'fornecedores_insumos'), idempotencyKey: 'conta-pagar-SINTETICO-0005',
      installments: [{ dueDate: '2027-01-10', amountCents: 50_000 }] })).rejects.toMatchObject({ code: 'FISCAL_RECEIVED_PAYABLE_INVALID' });
    const ok = await h.service.createPayable(h.ctx, id, { categoryId: defaultCategoryId(h.scope, 'fornecedores_insumos'), idempotencyKey: 'conta-pagar-SINTETICO-0006',
      installments: [{ dueDate: '2027-01-15', amountCents: 50_000 }, { dueDate: '2027-02-15', amountCents: 50_000 }] });
    expect(ok.payable.installments.map((row) => row.dueDate)).toEqual(['2027-01-15', '2027-02-15']);
  });

  it('nota desconhecida pelo destinatário não vira conta a pagar', async () => {
    const h = harness();
    const id = await h.received({ manifestation: 'desconhecimento' });
    await expect(h.service.createPayable(h.ctx, id, { categoryId: defaultCategoryId(h.scope, 'fornecedores_insumos'), idempotencyKey: 'conta-pagar-SINTETICO-0007' }))
      .rejects.toMatchObject({ code: 'FISCAL_RECEIVED_PAYABLE_NOT_ALLOWED', statusCode: 409 });
  });

  it('DDA do mesmo valor e fornecedor sugere ligar (nunca cria dois títulos)', async () => {
    const h = harness();
    const id = await h.received();
    h.backend.memory.addDda(h.scope, { id: randomUUID(), beneficiaryDocument: FORNECEDOR_A, beneficiaryName: 'Fornecedor SINTETICO Ltda', amountCents: 60_000,
      dueDate: '2027-01-10', status: 'novo' });
    h.backend.memory.addDda(h.scope, { id: randomUUID(), beneficiaryDocument: FORNECEDOR_A, beneficiaryName: 'Fornecedor SINTETICO Ltda', amountCents: 12_345,
      dueDate: '2027-01-10', status: 'novo' });
    h.backend.memory.addDda(h.scope, { id: randomUUID(), beneficiaryDocument: '45997418000153', beneficiaryName: 'Outro SINTETICO', amountCents: 40_000,
      dueDate: '2027-02-10', status: 'novo' });
    const suggestion = await h.service.suggestPayable(h.ctx, id);
    expect(suggestion.ddaMatches).toEqual([expect.objectContaining({ amountCents: 60_000, dueDate: '2027-01-10', matches: 'parcela', installmentNumber: '001' })]);
  });

  it('FIX-O8 item 5: em memória como no SQL — boleto já ligado a parcela não é sugerido; fornecedor excluído ou anonimizado não é usado', async () => {
    const h = harness();
    const id = await h.received();
    h.backend.memory.addDda(h.scope, { id: randomUUID(), beneficiaryDocument: FORNECEDOR_A, beneficiaryName: 'Fornecedor SINTETICO Ltda', amountCents: 60_000,
      dueDate: '2027-01-10', status: 'novo', installmentId: randomUUID() });
    h.backend.memory.addSupplier(h.scope, { id: randomUUID(), document: FORNECEDOR_A, name: 'Fornecedor excluído', deletedAt: '2026-12-01T10:00:00.000Z' });
    h.backend.memory.addSupplier(h.scope, { id: randomUUID(), document: FORNECEDOR_A, name: 'Fornecedor anonimizado', anonymizedAt: '2026-12-02T10:00:00.000Z' });
    const suggestion = await h.service.suggestPayable(h.ctx, id);
    expect(suggestion.ddaMatches).toEqual([]);
    expect(suggestion.supplier).toMatchObject({ partyId: null, willCreate: true, name: 'Fornecedor SINTETICO Ltda' });
  });
});

describe('FIX-O8 item 3 (ruling R-F4-18): ambiente da nota recebida × conta a pagar', () => {
  it.each(['producao', 'simulacao'] as const)('nota recebida em %s vira conta a pagar', async (environment) => {
    const h = harness();
    const id = await h.received({ environment });
    const created = await h.service.createPayable(h.ctx, id, { categoryId: defaultCategoryId(h.scope, 'fornecedores_insumos'), idempotencyKey: `conta-pagar-SINTETICO-${environment}` });
    expect(created).toMatchObject({ replayed: false, payable: { origin: 'nota_recebida', totalCents: 100_000 } });
  });

  it('nota recebida em homologação → 409 FISCAL_RECEIVED_PAYABLE_HOMOLOGATION, nada lançado; a sugestão avisa', async () => {
    const h = harness();
    const id = await h.received({ environment: 'homologacao' });
    const suggestion = await h.service.suggestPayable(h.ctx, id);
    expect(suggestion.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/homologação/u)]));
    const error = await h.service.createPayable(h.ctx, id, { categoryId: defaultCategoryId(h.scope, 'fornecedores_insumos'), idempotencyKey: 'conta-pagar-SINTETICO-homolog' })
      .then(() => null, (failure: { code: string; statusCode: number; message: string; details?: Record<string, unknown> }) => failure);
    expect(error).toMatchObject({ code: 'FISCAL_RECEIVED_PAYABLE_HOMOLOGATION', statusCode: 409, details: { environment: 'homologacao' } });
    expect(error!.message).toMatch(/Contas a pagar/u);
    expect(h.backend.memory.received(h.scope, id)!.payableDocumentId).toBeNull();
    const titles = await h.ledger.listTitles(undefined, h.scope, { direction: 'pagar' }, { costCenterIds: 'all', bankAccountIds: 'all' });
    expect(titles.items).toEqual([]);
    expect(h.audit).toEqual([]);
  });
});

describe('FIX-O8 item 4: duplicatas do XML × total da nota', () => {
  const category = (h: ReturnType<typeof harness>) => defaultCategoryId(h.scope, 'fornecedores_insumos');

  it('duplicatas somam diferente do total: sem acceptTotalMismatch → 422 PAYABLE_TOTAL_MISMATCH com os dois valores; nada lançado', async () => {
    const h = harness();
    const id = await h.received({ dups: [['001', '2027-01-10', '600.00'], ['002', '2027-02-10', '350.00']] }); // 950,00 × nota 1.000,00
    expect(await h.service.suggestPayable(h.ctx, id)).toMatchObject({ totalCents: 95_000, source: 'xml' });
    const error = await h.service.createPayable(h.ctx, id, { categoryId: category(h), idempotencyKey: 'conta-pagar-SINTETICO-diverge-1' })
      .then(() => null, (failure: { code: string; statusCode: number; message: string; details?: Record<string, unknown> }) => failure);
    expect(error).toMatchObject({ code: 'PAYABLE_TOTAL_MISMATCH', statusCode: 422, details: { noteTotalCents: 100_000, payableTotalCents: 95_000 } });
    expect(error!.message).toMatch(/acceptTotalMismatch/u);
    expect(h.backend.memory.received(h.scope, id)!.payableDocumentId).toBeNull();
    expect(h.audit).toEqual([]);
  });

  it('com acceptTotalMismatch: true lança pela soma das duplicatas e a trilha guarda o total da nota, o lançado e quem aceitou', async () => {
    const h = harness();
    const id = await h.received({ dups: [['001', '2027-01-10', '600.00'], ['002', '2027-02-10', '350.00']] });
    const created = await h.service.createPayable(h.ctx, id, { categoryId: category(h), idempotencyKey: 'conta-pagar-SINTETICO-diverge-2', acceptTotalMismatch: true });
    expect(created.payable.totalCents).toBe(95_000);
    const event = h.audit.find((row) => row.action === 'fiscal_received.payable.create');
    expect(event?.after).toMatchObject({ totalCents: 95_000, noteTotalCents: 100_000, totalMismatch: { noteTotalCents: 100_000, payableTotalCents: 95_000, acceptedBy: 'comprador-SINTETICO' } });
  });

  it('parcelas informadas que somam o total da nota não precisam de aceite; total igual não grava divergência', async () => {
    const h = harness();
    const id = await h.received({ dups: [['001', '2027-01-10', '600.00'], ['002', '2027-02-10', '350.00']] });
    const created = await h.service.createPayable(h.ctx, id, { categoryId: category(h), idempotencyKey: 'conta-pagar-SINTETICO-diverge-3',
      installments: [{ dueDate: '2027-01-10', amountCents: 60_000 }, { dueDate: '2027-02-10', amountCents: 40_000 }] });
    expect(created.payable.totalCents).toBe(100_000);
    const event = h.audit.find((row) => row.action === 'fiscal_received.payable.create');
    expect(event?.after).toMatchObject({ totalCents: 100_000, noteTotalCents: 100_000, totalMismatch: null });
    // Soma que não é nem o total da nota nem a das duplicatas continua inválida.
    const other = await h.received({ dups: [['001', '2027-01-10', '600.00'], ['002', '2027-02-10', '350.00']] });
    await expect(h.service.createPayable(h.ctx, other, { categoryId: category(h), idempotencyKey: 'conta-pagar-SINTETICO-diverge-4', acceptTotalMismatch: true,
      installments: [{ dueDate: '2027-01-10', amountCents: 50_000 }] })).rejects.toMatchObject({ code: 'FISCAL_RECEIVED_PAYABLE_INVALID' });
  });
});

describe('F4-F3: rotas da conta a pagar sugerida', () => {
  const fixtures: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (fixtures.length) await fixtures.pop()!.close();
  });

  async function fixture(access: (member: AccessTestMember) => EffectiveAccess) {
    const now = () => new Date('2026-12-20T15:00:00Z');
    const setup = new InMemoryFinanceSetupRepository({ now });
    const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
    const backend = inMemoryReceivedPayableBackend({ ledger, setup, parties: new InMemoryFinancePartyReader(), now });
    const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
    await setup.provisionDefaults(scope);
    const id = randomUUID();
    backend.memory.addReceived(scope, { id, model: 'nfe', accessKey: supplierKey(7), issuerCnpj: FORNECEDOR_A, issuerName: 'Fornecedor SINTETICO Ltda', totalCents: 100_000,
      issuedAt: '2026-12-08T12:00:00.000Z', providerStatus: 'autorizada', manifestationStatus: 'ciencia', payableDocumentId: null, environment: 'producao' });
    backend.memory.addXml(scope, id, nfeXml([['001', '2027-01-10', '1000.00']]));
    const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalReceivedPayables: { backend, audit: { record: async () => undefined } } } as Parameters<typeof buildTestApp>[1]);
    await context.app.ready();
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => access((request.actor?.id ?? '') as AccessTestMember));
    fixtures.push({ close: () => context.close() });
    return { app: context.app, id, scope, backend };
  }

  const grants = (list: Array<[string, string[]]>): EffectiveAccess => ({ profileId: 'teste', profileName: 'Teste', isOwner: false,
    grants: list.map(([resource, actions]) => ({ resource, actions, ownOnly: false })) as EffectiveAccess['grants'], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });

  it('toda rota do plugin tem decisão no fragmento f4-recebidas-a-pagar e vice-versa', async () => {
    const fx = await fixture(() => grants([]));
    const registered = fx.app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && (/\/received\/:id\/(payable|product-import)/u.test(route.path) || /\/documents\/:id\/settlement-links$/u.test(route.path)))
      .map((route) => `${route.method} ${route.path}`).sort();
    expect(registered).toEqual(Object.keys(fiscalReceivedPayablesRouteAccess.routes).sort());
  });

  it('FIX-O8 item 12: vínculos da nota — erro inesperado ao ler o perfil → 500; sem empresa na sessão (erro esperado) → 403 ACCESS_OWN_ONLY', async () => {
    const viewer = grants([['fiscal', ['view']]]);
    const fx = await fixture(() => viewer);
    const url = `/api/fiscal/v2/documents/${randomUUID()}/settlement-links`;
    const failWith = (error: Error) => {
      const seen = new WeakSet<object>();
      vi.spyOn(fx.app.access, 'forRequest').mockImplementation(async (request) => {
        // 1ª leitura (requireAccess) passa; a 2ª ("só os seus") falha.
        if (seen.has(request)) throw error;
        seen.add(request);
        return viewer;
      });
    };
    failWith(new Error('banco de perfis fora SINTETICO'));
    expect((await sendAs(fx.app, 'contador-1', { method: 'GET', url })).statusCode).toBe(500);
    failWith(new AccessContextError());
    const denied = await sendAs(fx.app, 'contador-1', { method: 'GET', url });
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied.body)).toBe('ACCESS_OWN_ONLY');
  });

  it('sem finance_payables.create → 403 antes do corpo; com as duas permissões lança', async () => {
    const onlyFiscal = grants([['fiscal_received', ['view', 'create', 'edit']], ['finance_payables', ['view']]]);
    const both = grants([['fiscal_received', ['view', 'create', 'edit']], ['finance_payables', ['view', 'create']]]);
    const fx = await fixture((member) => (member === 'financeiro-1' ? both : onlyFiscal));
    const body = { categoryId: defaultCategoryId(fx.scope, 'fornecedores_insumos'), idempotencyKey: 'conta-pagar-SINTETICO-rota-1' };
    const denied = await sendAs(fx.app, 'contador-1', { method: 'POST', url: `/api/fiscal/v2/received/${fx.id}/payable`, payload: { lixo: true } });
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied.body)).toMatch(/^ACCESS_/u);
    const suggestion = await sendAs(fx.app, 'contador-1', { method: 'GET', url: `/api/fiscal/v2/received/${fx.id}/payable-suggestion` });
    expect(suggestion.statusCode).toBe(200);
    const created = await sendAs(fx.app, 'financeiro-1', { method: 'POST', url: `/api/fiscal/v2/received/${fx.id}/payable`, payload: body });
    expect(created.statusCode).toBe(201);
    expect(JSON.parse(created.body).data).toMatchObject({ replayed: false, payable: { origin: 'nota_recebida', totalCents: 100_000 } });
    const again = await sendAs(fx.app, 'financeiro-1', { method: 'POST', url: `/api/fiscal/v2/received/${fx.id}/payable`, payload: { ...body, idempotencyKey: 'conta-pagar-SINTETICO-rota-2' } });
    expect(again.statusCode).toBe(409);
    expect(errorCode(again.body)).toBe('PAYABLE_ALREADY_CREATED');
    expect(ACCESS_TEST_MEMBERS['contador-1']).toBeDefined();
  });

  it('FIX-O8 item 4: rota — divergência sem aceite → 422 PAYABLE_TOTAL_MISMATCH (details em centavos); com acceptTotalMismatch: true → 201; tipo errado → 400', async () => {
    const both = grants([['fiscal_received', ['view', 'create', 'edit']], ['finance_payables', ['view', 'create']]]);
    const fx = await fixture(() => both);
    const id = randomUUID();
    fx.backend.memory.addReceived(fx.scope, { id, model: 'nfe', accessKey: supplierKey(8), issuerCnpj: FORNECEDOR_A, issuerName: 'Fornecedor SINTETICO Ltda',
      totalCents: 100_000, issuedAt: '2026-12-08T12:00:00.000Z', providerStatus: 'autorizada', manifestationStatus: 'ciencia', payableDocumentId: null, environment: 'simulacao' });
    fx.backend.memory.addXml(fx.scope, id, nfeXml([['001', '2027-01-10', '990.00']]));
    const url = `/api/fiscal/v2/received/${id}/payable`;
    const body = { categoryId: defaultCategoryId(fx.scope, 'fornecedores_insumos'), idempotencyKey: 'conta-pagar-SINTETICO-rota-diverge' };
    const refused = await sendAs(fx.app, 'financeiro-1', { method: 'POST', url, payload: body });
    expect(refused.statusCode, refused.body).toBe(422);
    expect(JSON.parse(refused.body).error).toMatchObject({ code: 'PAYABLE_TOTAL_MISMATCH', details: { noteTotalCents: 100_000, payableTotalCents: 99_000 } });
    expect((await sendAs(fx.app, 'financeiro-1', { method: 'POST', url, payload: { ...body, acceptTotalMismatch: 'sim' } })).statusCode).toBe(400);
    const accepted = await sendAs(fx.app, 'financeiro-1', { method: 'POST', url, payload: { ...body, acceptTotalMismatch: true } });
    expect(accepted.statusCode, accepted.body).toBe(201);
    expect(JSON.parse(accepted.body).data).toMatchObject({ payable: { totalCents: 99_000 } });
  });

  it('FIX-O8 item 3: rota — nota recebida em homologação → 409 FISCAL_RECEIVED_PAYABLE_HOMOLOGATION', async () => {
    const both = grants([['fiscal_received', ['view', 'create', 'edit']], ['finance_payables', ['view', 'create']]]);
    const fx = await fixture(() => both);
    const id = randomUUID();
    fx.backend.memory.addReceived(fx.scope, { id, model: 'nfe', accessKey: supplierKey(9), issuerCnpj: FORNECEDOR_A, issuerName: 'Fornecedor SINTETICO Ltda',
      totalCents: 100_000, issuedAt: '2026-12-08T12:00:00.000Z', providerStatus: 'autorizada', manifestationStatus: 'ciencia', payableDocumentId: null, environment: 'homologacao' });
    const response = await sendAs(fx.app, 'financeiro-1', { method: 'POST', url: `/api/fiscal/v2/received/${id}/payable`,
      payload: { categoryId: defaultCategoryId(fx.scope, 'fornecedores_insumos'), idempotencyKey: 'conta-pagar-SINTETICO-rota-homolog' } });
    expect(response.statusCode, response.body).toBe(409);
    expect(errorCode(response.body)).toBe('FISCAL_RECEIVED_PAYABLE_HOMOLOGATION');
  });

  it('o vínculo da nota com a liquidação exige notas fiscais: ver', async () => {
    const fx = await fixture((member) => (member === 'financeiro-1' ? grants([['fiscal', ['view']]]) : grants([])));
    const id = randomUUID();
    const denied = await sendAs(fx.app, 'contador-1', { method: 'GET', url: `/api/fiscal/v2/documents/${id}/settlement-links` });
    expect(denied.statusCode).toBe(403);
    const ok = await sendAs(fx.app, 'financeiro-1', { method: 'GET', url: `/api/fiscal/v2/documents/${id}/settlement-links` });
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body).data).toEqual({ fiscalDocumentId: id, links: [] });
  });
});
