import { describe, expect, it } from 'vitest';

import { isValidAccessKey } from '../shared/src/fiscal-keys.js';
import {
  TransportServiceError,
  TransportServiceService,
  createCteOriginReader,
  routeFiscalOriginReaders,
  validateTransportService,
} from '../api/src/fiscal/transport/index.js';
import { manualFiscalOriginReader } from '../api/src/fiscal/issuance/index.js';
import type { FiscalIssuanceError } from '../api/src/fiscal/issuance/index.js';
import {
  COMPANY_A,
  COMPANY_B,
  DESTINATARIO,
  DESTINATARIO_2,
  EST_A,
  NFE_1,
  NFE_2,
  PESSOA_B,
  REMETENTE,
  TENANT,
  TOMADOR_OUTRO,
  actor,
  cargaInput,
  osInput,
  simplificadoInput,
  transportBackend,
} from './helpers/transport-fixtures.js';

/*
 * F4-M1 (REQ-F4-105/106/107): prestação de transporte como operação de origem do CT-e — validação com fonte (MOC CT-e
 * 4.00, NT CT-e 2024.002 v1.05), idempotência, trava por nota viva, "só os seus" e o leitor de origem para a D4.
 * Dados SINTETICOS; repositório em memória (o Postgres está em f4-prestacoes-transporte.integration.test.ts).
 */
const clock = { now: () => new Date('2026-12-10T15:00:00.000Z') };
const service = (backend = transportBackend()) => ({ backend, svc: new TransportServiceService({ backend, clock }) });
const errorOf = async (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as TransportServiceError);
let seq = 0;
const key = () => `chave-m1-servico-${++seq}-SINTETICO`;

describe('F4-M1: prestação de transporte', () => {
  it('cria prestação com tomador remetente e duas NF-e transportadas', async () => {
    const { svc } = service();
    const ctx = actor();
    const { service: created, replayed } = await svc.create(ctx, { ...cargaInput(), idempotencyKey: key() });
    expect(replayed).toBe(false);
    expect(created.status).toBe('pronta');
    expect(created.taker).toBe('remetente');
    expect(created.transportedKeys).toEqual([NFE_1, NFE_2]);
    expect(created.transportedKeys.every((item) => isValidAccessKey(item))).toBe(true);
    expect(created.ownerId).toBe('financeiro-1');
    expect(ctx.events.map((event) => event.action)).toEqual(['fiscal.transport_service.create']);
    expect(JSON.stringify(ctx.events)).not.toContain(NFE_1);
  });

  it('chave de NF-e com DV errado → 422 FISCAL_ACCESS_KEY_INVALID', async () => {
    const { svc } = service();
    const wrongDv = `${NFE_1.slice(0, 43)}${(Number(NFE_1[43]) + 1) % 10}`;
    const error = await errorOf(svc.create(actor(), { ...cargaInput({ transportedKeys: [NFE_1, wrongDv] }), idempotencyKey: key() }));
    expect(error).toBeInstanceOf(TransportServiceError);
    expect(error?.code).toBe('FISCAL_ACCESS_KEY_INVALID');
    expect(error?.statusCode).toBe(422);
    expect(JSON.stringify(error?.details)).toContain('transportedKeys[1]');
    // Chave de outro modelo (CT-e 57) também não é NF-e transportada.
    const cteKey = `${NFE_1.slice(0, 20)}57${NFE_1.slice(22)}`;
    expect((await errorOf(svc.create(actor(), { ...cargaInput({ transportedKeys: [cteKey] }), idempotencyKey: key() })))?.code).toBe('FISCAL_ACCESS_KEY_INVALID');
  });

  it('prestação com nota viva não pode ser alterada → 409 FISCAL_ORIGIN_LOCKED', async () => {
    const { backend, svc } = service();
    const ctx = actor();
    const { service: created } = await svc.create(ctx, { ...cargaInput(), idempotencyKey: key() });
    backend.repository.markLive({ tenantId: TENANT, companyId: COMPANY_A }, created.id);
    expect((await svc.get(ctx, created.id)).status).toBe('faturada');
    const error = await errorOf(svc.update(ctx, created.id, { receivableCents: 100_000, expectedRowVersion: 1 }, key()));
    expect(error?.code).toBe('FISCAL_ORIGIN_LOCKED');
    expect(error?.statusCode).toBe(409);
    // Sem nota viva (rejeitada/cancelada): pode alterar, com versão nova e trilha.
    backend.repository.markLive({ tenantId: TENANT, companyId: COMPANY_A }, created.id, false);
    const updated = await svc.update(ctx, created.id, { receivableCents: 100_000, expectedRowVersion: 1 }, key());
    expect(updated.receivableCents).toBe(100_000);
    expect(updated.rowVersion).toBe(2);
    expect(ctx.events.map((event) => event.action)).toEqual(['fiscal.transport_service.create', 'fiscal.transport_service.update']);
  });

  it('mesma chave e mesmo corpo devolve a mesma prestação; outro corpo → 409 FISCAL_IDEMPOTENCY_CONFLICT', async () => {
    const { svc } = service();
    const same = key();
    const first = await svc.create(actor(), { ...cargaInput(), idempotencyKey: same });
    const again = await svc.create(actor(), { ...cargaInput(), idempotencyKey: same });
    expect(again.replayed).toBe(true);
    expect(again.service.id).toBe(first.service.id);
    const conflict = await errorOf(svc.create(actor(), { ...cargaInput({ receivableCents: 1 }), idempotencyKey: same }));
    expect(conflict?.code).toBe('FISCAL_IDEMPOTENCY_CONFLICT');
  });

  it('edição repetida com a mesma chave não cria outra versão; versão velha → 409', async () => {
    const { svc } = service();
    const ctx = actor();
    const { service: created } = await svc.create(ctx, { ...cargaInput(), idempotencyKey: key() });
    const editKey = key();
    const once = await svc.update(ctx, created.id, { receivableCents: 110_000, expectedRowVersion: 1 }, editKey);
    const twice = await svc.update(ctx, created.id, { receivableCents: 110_000, expectedRowVersion: 1 }, editKey);
    expect(twice.rowVersion).toBe(once.rowVersion);
    expect((await errorOf(svc.update(ctx, created.id, { receivableCents: 1, expectedRowVersion: 1 }, editKey)))?.code).toBe('FISCAL_IDEMPOTENCY_CONFLICT');
    expect((await errorOf(svc.update(ctx, created.id, { receivableCents: 1, expectedRowVersion: 1 }, key())))?.code).toBe('FISCAL_TRANSPORT_CONCURRENT_UPDATE');
  });

  it('F4-FIX-DS-C (C-04): edição sem a versão lida é recusada; reenviar a edição A depois da B não reaplica A', async () => {
    const { svc } = service();
    const ctx = actor();
    const { service: created } = await svc.create(ctx, { ...cargaInput(), idempotencyKey: key() });
    const blind = await errorOf(svc.update(ctx, created.id, { receivableCents: 1 } as Parameters<typeof svc.update>[2], key()));
    expect(blind?.code).toBe('FISCAL_TRANSPORT_INVALID');
    const keyA = key();
    const editA = { receivableCents: 100_000, expectedRowVersion: 1 };
    await svc.update(ctx, created.id, editA, keyA);
    await svc.update(ctx, created.id, { receivableCents: 90_000, expectedRowVersion: 2 }, key());
    expect((await errorOf(svc.update(ctx, created.id, editA, keyA)))?.code).toBe('FISCAL_TRANSPORT_CONCURRENT_UPDATE');
    expect(await svc.get(ctx, created.id)).toMatchObject({ rowVersion: 3, receivableCents: 90_000 });
  });

  it('F4-FIX-DS-C (C-05): no conflito da criação (mesma chave ao mesmo tempo), "só os seus" não recebe a prestação de outra pessoa', async () => {
    const { backend, svc } = service();
    const input = { ...cargaInput(), idempotencyKey: key() };
    await svc.create(actor(COMPANY_A, 'financeiro-1'), input);
    const original = backend.repository.findByIdempotencyKey.bind(backend.repository);
    let calls = 0;
    backend.repository.findByIdempotencyKey = async (...args) => (calls++ === 0 ? null : original(...args));
    expect((await errorOf(svc.create(actor(COMPANY_A, 'vendedor-1', true), input)))?.code).toBe('FISCAL_TRANSPORT_SERVICE_NOT_FOUND');
    expect(calls).toBe(2);
  });

  it('F4-FIX-DS-C (C-10): a lista confere a nota viva da página inteira numa consulta, não uma por linha', async () => {
    const { backend, svc } = service();
    const { service: first } = await svc.create(actor(), { ...cargaInput(), idempotencyKey: key() });
    await svc.create(actor(), { ...cargaInput(), idempotencyKey: key() });
    backend.repository.markLive({ tenantId: TENANT, companyId: COMPANY_A }, first.id);
    let perRow = 0;
    const single = backend.repository.hasLiveFiscalDocument.bind(backend.repository);
    backend.repository.hasLiveFiscalDocument = async (...args) => { perRow += 1; return single(...args); };
    const listed = await svc.list(actor(), {});
    expect(Object.fromEntries(listed.items.map((item) => [item.id === first.id ? 'viva' : 'livre', item.status]))).toEqual({ viva: 'faturada', livre: 'pronta' });
    expect(perRow).toBe(0);
  });

  it('empresa B não lê prestação da A; vendedor "só os seus" só vê as próprias', async () => {
    const { svc } = service();
    const { service: fromSeller } = await svc.create(actor(COMPANY_A, 'vendedor-1', true), { ...cargaInput(), idempotencyKey: key() });
    const { service: fromOther } = await svc.create(actor(COMPANY_A, 'financeiro-1'), { ...cargaInput(), idempotencyKey: key() });
    expect((await errorOf(svc.get(actor(COMPANY_B), fromOther.id)))?.code).toBe('FISCAL_TRANSPORT_SERVICE_NOT_FOUND');
    const sellerView = await svc.list(actor(COMPANY_A, 'vendedor-1', true), {});
    expect(sellerView.items.map((item) => item.id)).toEqual([fromSeller.id]);
    expect((await errorOf(svc.get(actor(COMPANY_A, 'vendedor-1', true), fromOther.id)))?.code).toBe('FISCAL_TRANSPORT_SERVICE_NOT_FOUND');
    expect((await svc.list(actor(COMPANY_A), {})).total).toBe(2);
  });

  it('pessoa de outra empresa ou estabelecimento inexistente → recusa sem gravar', async () => {
    const { svc } = service();
    const otherParty = await errorOf(svc.create(actor(), {
      ...cargaInput({ parties: [{ partyId: PESSOA_B, role: 'remetente' }, { partyId: DESTINATARIO_2, role: 'destinatario' }] }), idempotencyKey: key(),
    }));
    expect(otherParty?.code).toBe('FISCAL_TRANSPORT_PARTY_NOT_FOUND');
    const otherEst = await errorOf(svc.create(actor(), { ...cargaInput({ establishmentId: '0c000000-0000-4000-8000-0000000000c1' }), idempotencyKey: key() }));
    expect(otherEst?.code).toBe('FISCAL_TRANSPORT_ESTABLISHMENT_NOT_FOUND');
    expect((await svc.list(actor(), {})).total).toBe(0);
  });
});

describe('F4-M1: regras com fonte (MOC CT-e 4.00 e NT CT-e 2024.002)', () => {
  const problems = (input: Parameters<typeof validateTransportService>[0]) => validateTransportService(input).problems.map((item) => `${item.field}: ${item.problem}`);

  it('CFOP pela relação do MOC e pela matriz de início/fim (5 mesma UF, 6 outra UF, 7 exterior)', () => {
    expect(problems(cargaInput())).toEqual([]);
    expect(problems(cargaInput({ cfop: '5102' })).join()).toContain('relação de CFOP válidos');
    expect(problems(cargaInput({ cfop: '6353' })).join()).toContain('começa por 5');
    expect(problems(cargaInput({ cfop: '5353', endUf: 'DF', endCityIbge: '5300108' })).join()).toContain('começa por 6');
    expect(problems(cargaInput({ cfop: '7358', endUf: 'EX', endCityIbge: '9999999' }))).toEqual([]);
  });

  it('município tem de ser da UF; tomador indicado tem de existir no papel', () => {
    expect(problems(cargaInput({ endCityIbge: '5300108' })).join()).toContain('não é da UF GO');
    expect(problems(cargaInput({ taker: 'expedidor' })).join()).toContain('não há expedidor');
    expect(problems(cargaInput({ taker: 'outro' })).join()).toContain('tomador_outro');
  });

  it('valor a receber ≤ valor da prestação; componentes somam a prestação; limite R$ 9.999.999,99', () => {
    expect(problems(cargaInput({ receivableCents: 120_001 })).join()).toContain('valor a receber maior');
    expect(problems(cargaInput({ components: [{ name: 'FRETE PESO', valueCents: 1 }] })).join()).toContain('componentes somam 1');
    expect(problems(cargaInput({ serviceValueCents: 1_000_000_000, receivableCents: 0, components: [] })).join()).toContain('999999999');
  });

  it('NF-e repetida e CT-e normal sem documento são recusados; redespacho intermediário pode ir sem infDoc', () => {
    expect(problems(cargaInput({ transportedKeys: [NFE_1, NFE_1] })).join()).toContain('NF-e repetida');
    expect(problems(cargaInput({ transportedKeys: [] })).join()).toContain('infDoc');
    expect(problems(cargaInput({ transportedKeys: [], serviceType: 'redespacho_intermediario' }))).toEqual([]);
  });

  it('cteos não aceita carga nem documentos e exige o tipo de serviço e a descrição', () => {
    expect(problems(osInput())).toEqual([]);
    const withCargo = problems(osInput({ cargo: cargaInput().cargo, transportedKeys: [NFE_1] })).join();
    expect(withCargo).toContain('não tem carga');
    expect(withCargo).toContain('não tem documentos transportados');
    expect(problems(osInput({ osService: null, serviceDescription: null })).join()).toContain('tipo do serviço do CT-e OS');
  });

  it('simplificado: uma entrega por destinatário, entregas somam a prestação e cada uma com NF-e', () => {
    expect(problems(simplificadoInput())).toEqual([]);
    expect(problems(simplificadoInput({ deliveries: [] })).join()).toContain('de 1 a 999 entregas');
    const wrongSum = simplificadoInput();
    wrongSum.deliveries![1]!.valueCents = 1;
    expect(problems(wrongSum).join()).toContain('as entregas somam');
    const repeated = simplificadoInput();
    repeated.deliveries![1]!.transportedKeys = [NFE_1];
    expect(problems(repeated).join()).toContain('NF-e repetida');
    expect(problems(simplificadoInput({ taker: 'destinatario' })).join()).toContain('um único tomador');
  });
});

describe('F4-M1: leitor de origem da D4 (prestacao_transporte)', () => {
  it('lê a prestação com pessoas, emitente e RNTRC configurado; o dono é quem lançou e o destinatário da nota é o tomador', async () => {
    const { backend, svc } = service();
    const { service: created } = await svc.create(actor(COMPANY_A, 'vendedor-1'), { ...osInput(), idempotencyKey: key() });
    const reader = createCteOriginReader(backend.repository);
    const snapshot = await reader.read(undefined, { tenantId: TENANT, companyId: COMPANY_A }, { kind: 'prestacao_transporte', id: created.id }, { actorId: 'financeiro-1' });
    expect(snapshot.ownerUserId).toBe('vendedor-1');
    expect(snapshot.recipientPartyId).toBe(TOMADOR_OUTRO);
    expect(snapshot.factDate).toBe('2026-12-10');
    const payload = snapshot.payload as { service: { id: string }; parties: Record<string, unknown>; emitter: { establishmentId: string }; carrier: { rntrcConfigured: boolean } };
    expect(payload.service.id).toBe(created.id);
    expect(Object.keys(payload.parties)).toEqual([TOMADOR_OUTRO]);
    expect(payload.emitter.establishmentId).toBe(EST_A);
    expect(payload.carrier.rntrcConfigured).toBe(true);
    expect(JSON.stringify(payload)).not.toMatch(/rntrc"\s*:\s*"/iu);
  });

  it('prestação de outra empresa → 404 FISCAL_ORIGIN_NOT_FOUND; outro tipo de origem → 409 sem leitor', async () => {
    const { backend, svc } = service();
    const { service: created } = await svc.create(actor(), { ...cargaInput(), idempotencyKey: key() });
    const reader = routeFiscalOriginReaders({ manual: manualFiscalOriginReader(), prestacao_transporte: createCteOriginReader(backend.repository) });
    const fromB = await reader.read(undefined, { tenantId: TENANT, companyId: COMPANY_B }, { kind: 'prestacao_transporte', id: created.id }, { actorId: 'x' })
      .then(() => null, (error: FiscalIssuanceError) => error);
    expect(fromB?.code).toBe('FISCAL_ORIGIN_NOT_FOUND');
    const sale = await reader.read(undefined, { tenantId: TENANT, companyId: COMPANY_A }, { kind: 'venda', id: created.id }, { actorId: 'x' })
      .then(() => null, (error: FiscalIssuanceError) => error);
    expect(sale?.code).toBe('FISCAL_ORIGIN_KIND_NOT_AVAILABLE');
  });

  it('simplificado: as pessoas de cada entrega vêm no snapshot', async () => {
    const { backend, svc } = service();
    const { service: created } = await svc.create(actor(), { ...simplificadoInput(), idempotencyKey: key() });
    const snapshot = await createCteOriginReader(backend.repository).read(undefined, { tenantId: TENANT, companyId: COMPANY_A },
      { kind: 'prestacao_transporte', id: created.id }, { actorId: 'x' });
    expect(Object.keys((snapshot.payload as { parties: object }).parties).sort()).toEqual([DESTINATARIO, DESTINATARIO_2, REMETENTE].sort());
    expect(snapshot.recipientPartyId).toBe(REMETENTE);
  });
});
