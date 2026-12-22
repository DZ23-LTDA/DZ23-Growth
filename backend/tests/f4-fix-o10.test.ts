import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { InMemoryGasRepository } from '../api/src/fiscal/gas/index.js';
import { assertMdfeComposable } from '../api/src/fiscal/manifest/index.js';
import { inMemoryReceivedProductImportBackend } from '../api/src/fiscal/received/product-import.repository.js';
import { authorizationProofFromXml } from '../api/src/fiscal/providers/focus/focus-provider.adapter.js';
import { createFiscalProviderRouter } from '../api/src/fiscal/providers/router.js';
import { zonedDateTime } from '../api/src/fiscal/transport/cte-events.js';
import { TransportServiceService, createCteDocumentComposer, createCteOriginReader } from '../api/src/fiscal/transport/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, accessTestToken, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { chave44Sintetica } from './fixtures/open-notas/documentos-v2.js';
import { supplierKey } from './helpers/fiscal-received-fakes.js';
import { COMPANY_A, EST_A, TENANT, actor, cargaInput, syntheticTransportTax, transportBackend, transportSeed } from './helpers/transport-fixtures.js';

import type { EffectiveAccess, AccessGrant } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { FiscalIssuanceError, FiscalOriginSnapshot } from '../api/src/fiscal/issuance/index.js';
import type { MdfeOriginPayload } from '../api/src/fiscal/manifest/index.js';
import type { DocumentKind, FiscalProviderClientV2, FiscalProviderId } from '../api/src/fiscal/providers/fiscal-provider.port.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F4-FIX-O10: correções da auditoria Codex + DeepSeek (dados SINTETICOS).
 *   1. comprovante de entrega do CT-e: data/hora local impossível (31/02, 24:00, 10:60, 29/02 fora do bissexto, hora que o
 *      fuso pulou) é recusada — nunca vira outro instante;
 *   2. `cursor` na lista antiga de notas só com `legacy=true` (sem ele → 400, não ignorado);
 *   3. RNTRC do cadastro do estabelecimento: só os modelos de transporte leem, e a falha de leitura propaga (falha fechada);
 *   4. a prova de autorização da Focus só vale com o `infProt` dentro do grupo `prot*` do modelo, na raiz de processo do modelo;
 *   5. portão do RNTRC: vale o cadastro, que vai no pedido pelos dois emissores (JUNCAO-R27-W1: antes o open_notas_br só aceitava o cofre dele)
 *      (FIX-O11: ou o RNTRC da conexão da Focus; o cofre do open_notas_br não conta para a Focus — `f4-fix-o11.test.ts`);
 *   6. lançar leitura do medidor da NFGás é dado da empresa: "só os seus" recebe 403 ACCESS_OWN_ONLY;
 *   7. nota recebida de homologação não entra no catálogo (prévia e confirmação da importação de produtos → 409).
 */

describe('FIX-O10 (1): data e hora local do comprovante de entrega do CT-e', () => {
  const refused = (local: string, field?: string) => {
    try {
      zonedDateTime(local, 'America/Sao_Paulo', field);
      return null;
    } catch (error) {
      return error as { code?: string; details?: { problems?: Array<{ field: string }> } };
    }
  };

  it.each([
    ['31 de fevereiro', '2026-02-31T10:30'],
    ['24:00', '2026-12-11T24:00'],
    ['minuto 60', '2026-12-11T10:60'],
    ['segundo 60', '2026-12-11T10:30:60'],
    ['29/02 em ano não bissexto', '2026-02-29T10:00'],
    ['mês 13', '2026-13-01T10:00'],
    ['dia 00', '2026-12-00T10:00'],
  ])('%s → recusa FISCAL_TRANSPORT_INVALID no campo dhEntrega (não normaliza para outro instante)', (_name, local) => {
    const error = refused(local);
    expect(error?.code).toBe('FISCAL_TRANSPORT_INVALID');
    expect(error?.details?.problems?.[0]?.field).toBe('dhEntrega');
  });

  it('o campo recusado é o informado (dhHashEntrega)', () => {
    expect(refused('2026-02-31T10:30', 'dhHashEntrega')?.details?.problems?.[0]?.field).toBe('dhHashEntrega');
  });

  it('29/02 em ano bissexto e a hora normal passam com o deslocamento do fuso', () => {
    expect(zonedDateTime('2028-02-29T10:00', 'America/Sao_Paulo')).toBe('2028-02-29T10:00:00-03:00');
    expect(zonedDateTime('2026-12-11T23:59:59', 'America/Cuiaba')).toBe('2026-12-11T23:59:59-04:00');
  });

  it('horário de verão (histórico): hora que o relógio pulou é recusada; a hora repetida da volta é aceita', () => {
    // 04/11/2018: 00:00 → 01:00 em São Paulo (00:30 não existiu).
    expect(refused('2018-11-04T00:30')?.code).toBe('FISCAL_TRANSPORT_INVALID');
    // 16/02/2019: 23:59 do verão → 23:00 de novo (23:30 aconteceu duas vezes): aceita, repetindo a hora digitada.
    expect(zonedDateTime('2019-02-16T23:30', 'America/Sao_Paulo')).toMatch(/^2019-02-16T23:30:00-0[23]:00$/u);
  });
});

describe('FIX-O10 (2): GET /api/fiscal/documents — cursor só com legacy=true', () => {
  it('cursor sem legacy=true → 400; com legacy=true continua; sem cursor, a lista de antes', async () => {
    const app = await buildTestApp({}, {
      billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
      moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['fiscal'])),
      ...accessTestMemberData(),
    });
    try {
      const headers = { authorization: `Bearer ${await accessTestToken('dono-1')}` };
      for (const url of ['/api/fiscal/documents?cursor=abc', '/api/fiscal/documents?legacy=false&cursor=abc']) {
        const response = await app.app.inject({ method: 'GET', url, headers });
        expect({ url, status: response.statusCode }).toEqual({ url, status: 400 });
      }
      const legacy = await app.app.inject({ method: 'GET', url: '/api/fiscal/documents?legacy=true&cursor=abc', headers });
      expect(errorCode(legacy.body)).toBe('FISCAL_LEGACY_CURSOR_INVALID');
      expect((await app.app.inject({ method: 'GET', url: '/api/fiscal/documents?legacy=false', headers })).statusCode).toBe(200);
    } finally {
      await app.app.close();
    }
  });
});

describe('FIX-O10 (3): RNTRC do estabelecimento — só transporte lê; falha de leitura propaga', () => {
  const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
  const MATRIZ = '0c5a0000-0000-4000-8000-0000000000a1';
  const kinds: DocumentKind[] = ['nfe', 'nfce', 'nfse', 'cte', 'cteos', 'cte_simplificado', 'mdfe'];
  const client = { capabilities: () => ({ documentTypes: kinds }) } as unknown as FiscalProviderClientV2;
  const router = (rntrc: () => Promise<string | null>) => createFiscalProviderRouter({
    providers: { get: () => client, isSimulator: () => false },
    connections: { credential: async () => ({ apiKey: 'k-SINTETICA', registrations: { rntrc: '11112222' } }) },
    establishments: { find: async (_scope, id) => ({ id, cnpj: '11222333000181', active: true }) },
    profiles: { current: async () => ({ fiscalProviderOverride: 'focus_nfe', fiscalProviderModels: null, emissionEnvironment: 'homologacao' }) },
    carrier: { rntrc: rntrc },
  });

  it('NF-e, NFC-e e NFS-e pela Focus não leem o cadastro do transportador (nem caem quando ele falha)', async () => {
    const reads = vi.fn(async () => { throw new Error('banco fora do ar (SINTETICO)'); });
    const focus = router(reads);
    for (const type of ['nfe', 'nfce', 'nfse'] as const) {
      const issue = await focus.forIssue(SCOPE, { type, establishmentId: MATRIZ, cityIbge: null });
      expect(issue.context.credential.registrations).toEqual({ rntrc: '11112222' });
      const doc = await focus.forDocument(SCOPE, { providerId: 'focus_nfe', environment: 'homologacao', establishmentId: MATRIZ, type });
      expect(doc.context.credential.registrations).toEqual({ rntrc: '11112222' });
    }
    expect(reads).not.toHaveBeenCalled();
  });

  it('CT-e, CT-e OS, CT-e Simplificado e MDF-e: leem o cadastro; falha na leitura → erro (não cai no RNTRC da conexão)', async () => {
    for (const type of ['cte', 'cteos', 'cte_simplificado', 'mdfe'] as const) {
      expect((await router(async () => '87654321').forIssue(SCOPE, { type, establishmentId: MATRIZ, cityIbge: null })).context.credential.registrations)
        .toEqual({ rntrc: '87654321' });
      const failing = router(async () => { throw new Error('banco fora do ar (SINTETICO)'); });
      await expect(failing.forIssue(SCOPE, { type, establishmentId: MATRIZ, cityIbge: null })).rejects.toThrow('banco fora do ar (SINTETICO)');
      await expect(failing.forDocument(SCOPE, { providerId: 'focus_nfe', environment: 'homologacao', establishmentId: MATRIZ, type })).rejects.toThrow('banco fora do ar');
    }
  });
});

describe('FIX-O10 (4): prova de autorização da Focus — infProt só dentro do protocolo do modelo', () => {
  const CTE = chave44Sintetica('57', 401);
  const MDFE = chave44Sintetica('58', 402);
  const inf = (tag: string, key: string, nProt: string) => `<infProt><tpAmb>2</tpAmb><${tag}>${key}</${tag}><dhRecbto>2026-12-01T10:00:00-03:00</dhRecbto>`
    + `<nProt>${nProt}</nProt><cStat>100</cStat></infProt>`;

  it('processos reais do modelo continuam aceitos (cteProc, cteOSProc, cteSimpProc, mdfeProc)', () => {
    expect(authorizationProofFromXml(`<cteProc><CTe/><protCTe>${inf('chCTe', CTE, '135260000000009')}</protCTe></cteProc>`, 'cte'))
      .toMatchObject({ chave: CTE, nProt: '135260000000009', cStat: '100', tpAmb: '2' });
    expect(authorizationProofFromXml(`<cteOSProc><CTeOS/><protCTe>${inf('chCTe', CTE, '135260000000010')}</protCTe></cteOSProc>`, 'cteos')).toMatchObject({ nProt: '135260000000010' });
    expect(authorizationProofFromXml(`<cteSimpProc><CTeSimp/><protCTe>${inf('chCTe', CTE, '135260000000011')}</protCTe></cteSimpProc>`, 'cte_simplificado'))
      .toMatchObject({ nProt: '135260000000011' });
    expect(authorizationProofFromXml(`<mdfeProc><MDFe/><protMDFe>${inf('chMDFe', MDFE, '935260000000012')}</protMDFe></mdfeProc>`, 'mdfe')).toMatchObject({ chave: MDFE });
  });

  it.each([
    ['infProt solto na raiz', `<cteProc><CTe/>${inf('chCTe', CTE, '135260000000020')}</cteProc>`],
    ['infProt dentro do CT-e (conteúdo do emitente)', `<cteProc><CTe><infAdic>${inf('chCTe', CTE, '135260000000021')}</infAdic></CTe></cteProc>`],
    ['grupo de protocolo de outro modelo', `<cteProc><CTe/><protMDFe>${inf('chCTe', CTE, '135260000000022')}</protMDFe></cteProc>`],
    ['raiz de outro modelo', `<mdfeProc><MDFe/><protCTe>${inf('chCTe', CTE, '135260000000023')}</protCTe></mdfeProc>`],
    ['só o CT-e, sem processo', `<CTe><protCTe>${inf('chCTe', CTE, '135260000000024')}</protCTe></CTe>`],
    ['protocolo aninhado fora da raiz', `<cteProc><CTe/><outro><protCTe>${inf('chCTe', CTE, '135260000000025')}</protCTe></outro></cteProc>`],
  ])('%s → sem prova (igual a "sem XML")', (_name, xml) => {
    expect(authorizationProofFromXml(xml, 'cte')).toBeNull();
  });

  it('infProt falso ANTES do protocolo verdadeiro: vale só o do protCTe', () => {
    const xml = `<cteProc><CTe><infAdic>${inf('chCTe', CTE, '135260000000030')}</infAdic></CTe><protCTe>${inf('chCTe', CTE, '135260000000031')}</protCTe></cteProc>`;
    expect(authorizationProofFromXml(xml, 'cte')).toMatchObject({ nProt: '135260000000031' });
  });

  it('NF-e não passa por aqui (a chave dela vem do chave_nfe da Focus): sem modelo de prova em XML → null', () => {
    expect(authorizationProofFromXml(`<nfeProc><NFe/><protNFe>${inf('chNFe', chave44Sintetica('55', 403), '135260000000040')}</protNFe></nfeProc>`, 'nfe')).toBeNull();
  });
});

describe('FIX-O10 (5): portão do RNTRC × emissor do modelo', () => {
  const scope = { tenantId: TENANT, companyId: COMPANY_A };
  const knownAt = new Date('2026-12-10T15:00:00.000Z');
  let seq = 0;

  async function originWith(carrier: { rntrcConfigured: boolean; rntrcRegistered?: boolean }): Promise<FiscalOriginSnapshot> {
    const backend = transportBackend(transportSeed({ carrier: { [EST_A]: { ...carrier, osRegistrationConfigured: true } } }));
    const svc = new TransportServiceService({ backend, clock: { now: () => knownAt } });
    const { service } = await svc.create(actor(), { ...cargaInput(), idempotencyKey: `chave-fix-o10-rntrc-${++seq}-SINTETICO` });
    return createCteOriginReader(backend.repository).read(undefined, scope, { kind: 'prestacao_transporte', id: service.id }, { actorId: 'financeiro-1' });
  }
  const input = (origin: FiscalOriginSnapshot) => ({ scope, actorId: 'financeiro-1', origin, type: 'cte' as const, purpose: 'normal' as const, establishmentId: EST_A, knownAt });
  const emitter = (providerId: FiscalProviderId) => ({ providerFor: vi.fn(async () => providerId) });
  const codeOf = (promise: Promise<unknown>) => promise.then(() => 'ok', (error: { code?: string }) => error.code);

  it('CT-e com o RNTRC no cadastro do DZ23 passa pelos dois emissores (JUNCAO-R27-W1: o número vai no pedido); sem nenhum, recusa', async () => {
    const origin = await originWith({ rntrcConfigured: false, rntrcRegistered: true });
    const taxes = syntheticTransportTax();
    expect(await codeOf(createCteDocumentComposer({ taxes }).compose(undefined, input(origin)))).toBe('ok');
    const open = emitter('open_notas_br');
    expect(await codeOf(createCteDocumentComposer({ taxes, emitter: open }).compose(undefined, input(origin)))).toBe('ok');
    expect(await codeOf(createCteDocumentComposer({ taxes, emitter: open }).compose(undefined, input(await originWith({ rntrcConfigured: false }))))).toBe('FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED');
    expect(open.providerFor).toHaveBeenCalledWith(scope, EST_A, 'cte');
    expect(await codeOf(createCteDocumentComposer({ taxes, emitter: emitter('focus_nfe') }).compose(undefined, input(origin)))).toBe('ok');
  });

  // FIX-O11 mudou este caso: o cofre do open_notas_br só vale pelo open_notas_br, então o emissor é sempre perguntado
  // (antes o cofre preenchido liberava sem perguntar; pela Focus isso deixava passar uma nota que a Focus recusaria).
  it('CT-e com o RNTRC no cofre do emissor: passa pelo open_notas_br (perguntado); sem nenhum: recusa', async () => {
    const taxes = syntheticTransportTax();
    const ask = emitter('open_notas_br');
    expect(await codeOf(createCteDocumentComposer({ taxes, emitter: ask }).compose(undefined, input(await originWith({ rntrcConfigured: true }))))).toBe('ok');
    expect(ask.providerFor).toHaveBeenCalledWith(scope, EST_A, 'cte');
    expect(await codeOf(createCteDocumentComposer({ taxes, emitter: emitter('focus_nfe') }).compose(undefined, input(await originWith({ rntrcConfigured: false })))))
      .toBe('FISCAL_TRANSPORT_RNTRC_NOT_CONFIGURED');
  });

  it('MDF-e de prestador: o cadastro do DZ23 basta pelos dois emissores (JUNCAO-R27-W1); sem ele, recusa', () => {
    const payload = { manifest: { emitterType: 'prestador_servico' }, drivers: [], carrier: { rntrcConfigured: false, rntrcRegistered: true } } as unknown as MdfeOriginPayload;
    const codeFor = (emitterId?: FiscalProviderId, body = payload) => {
      try {
        assertMdfeComposable(body, emitterId);
        return 'ok';
      } catch (error) {
        return (error as { code?: string }).code;
      }
    };
    const without = { ...payload, carrier: { rntrcConfigured: false, rntrcRegistered: false } } as MdfeOriginPayload;
    expect(codeFor(undefined, without)).toBe('MDFE_RNTRC_NOT_CONFIGURED');
    expect(codeFor('open_notas_br', without)).toBe('MDFE_RNTRC_NOT_CONFIGURED');
    expect(codeFor()).toBe('MDFE_DRIVER_REQUIRED');
    expect(codeFor('open_notas_br')).toBe('MDFE_DRIVER_REQUIRED');
    // O RNTRC passa; a próxima conferência (condutor) é a que recusa este corpo de teste.
    expect(codeFor('focus_nfe')).toBe('MDFE_DRIVER_REQUIRED');
  });

  it('a recusa continua a mesma de antes (409, nada enviado)', async () => {
    const origin = await originWith({ rntrcConfigured: false });
    const error = await createCteDocumentComposer({ taxes: syntheticTransportTax() }).compose(undefined, input(origin)).then(() => null, (failure: FiscalIssuanceError) => failure);
    expect(error?.statusCode).toBe(409);
  });
});

describe('FIX-O10 (7): importar produtos de nota recebida de homologação é recusado', () => {
  const fixtures: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (fixtures.length) await fixtures.pop()!.close();
  });
  const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
  const XML = `<nfeProc><NFe><infNFe Id="NFe${supplierKey(71)}"><det nItem="1"><prod><cProd>COD-O10</cProd><cEAN>SEM GTIN</cEAN>`
    + '<xProd>Parafuso SINTETICO O10</xProd><NCM>73181500</NCM><CFOP>5102</CFOP><uCom>UN</uCom><qCom>1.0000</qCom><vUnCom>2.50</vUnCom></prod></det>'
    + '</infNFe></NFe></nfeProc>';
  const both: EffectiveAccess = { profileId: 'fixo10', profileName: 'Importa SINTETICO', isOwner: false,
    grants: [{ resource: 'fiscal_received', actions: ['view', 'create'], ownOnly: false }, { resource: 'products', actions: ['view', 'create'], ownOnly: false }] as AccessGrant[],
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

  async function fixture(environment: string) {
    const backend = inMemoryReceivedProductImportBackend();
    const id = randomUUID();
    backend.memory.addReceived(SCOPE, { id, model: 'nfe', accessKey: supplierKey(71), providerStatus: 'autorizada', manifestationStatus: 'ciencia', environment });
    backend.memory.addXml(SCOPE, id, new TextEncoder().encode(XML));
    const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalReceivedPayables: { productImport: backend, audit: { record: async () => undefined } } } as Parameters<typeof buildTestApp>[1]);
    await context.app.ready();
    vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(both);
    fixtures.push({ close: () => context.close() });
    return { app: context.app, url: `/api/fiscal/v2/received/${id}/product-import`, backend };
  }

  it('homologação: prévia e confirmação → 409 FISCAL_RECEIVED_PRODUCT_IMPORT_HOMOLOGATION; nada no catálogo', async () => {
    const fx = await fixture('homologacao');
    const preview = await sendAs(fx.app, 'financeiro-1', { method: 'GET', url: fx.url });
    expect({ status: preview.statusCode, code: errorCode(preview.body) }).toEqual({ status: 409, code: 'FISCAL_RECEIVED_PRODUCT_IMPORT_HOMOLOGATION' });
    const confirm = await sendAs(fx.app, 'financeiro-1', { method: 'POST', url: fx.url, payload: { previewHash: 'a'.repeat(64), idempotencyKey: 'importar-o10-SINTETICO-0001' } });
    expect({ status: confirm.statusCode, code: errorCode(confirm.body) }).toEqual({ status: 409, code: 'FISCAL_RECEIVED_PRODUCT_IMPORT_HOMOLOGATION' });
    expect(fx.backend.memory.imports(SCOPE)).toEqual([]);
  });

  it.each(['simulacao', 'producao'])('%s: prévia 200 e confirmação 201', async (environment) => {
    const fx = await fixture(environment);
    const preview = await sendAs(fx.app, 'financeiro-1', { method: 'GET', url: fx.url });
    expect(preview.statusCode, preview.body).toBe(200);
    const { previewHash } = JSON.parse(preview.body).data.preview as { previewHash: string };
    const confirm = await sendAs(fx.app, 'financeiro-1', { method: 'POST', url: fx.url, payload: { previewHash, idempotencyKey: 'importar-o10-SINTETICO-0002' } });
    expect(confirm.statusCode, confirm.body).toBe(201);
  });
});

describe('FIX-O10 (6): lançar leitura do medidor da NFGás é dado da empresa', () => {
  const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
  const PRODUCT = '0c5a0000-0000-4000-8000-0000000d0101';
  const CONTRACT = '0c5a0000-0000-4000-8000-0000000d0102';
  const fixtures: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (fixtures.length) await fixtures.pop()!.close();
  });

  const preset = (member: AccessTestMember): EffectiveAccess => {
    const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
    return {
      profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
      grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
      scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    };
  };
  const custom = (ownOnly: boolean): EffectiveAccess => ({
    profileId: `fixo10:fiscal-criar-${ownOnly ? 'so-os-seus' : 'tudo'}`, profileName: 'Lança leitura SINTETICO', isOwner: false,
    grants: [{ resource: 'fiscal', actions: ['view', 'create'], ownOnly } as AccessGrant],
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  });

  it('perfil "fiscal: criar só os seus" → 403 ACCESS_OWN_ONLY antes do corpo; "fiscal: criar" da empresa → 201', async () => {
    const gas = new InMemoryGasRepository({ products: { [PRODUCT]: SCOPE }, contracts: { [CONTRACT]: SCOPE } });
    const audit: AuditSink = { record: async () => undefined };
    const transaction = <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => work(undefined);
    const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalGas: { backend: { repository: gas, transaction }, audit } } as Parameters<typeof buildTestApp>[1]);
    await context.app.ready();
    fixtures.push({ close: () => context.close() });
    let profile: EffectiveAccess | null = null;
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => profile ?? preset((request.actor?.id ?? '') as AccessTestMember));
    const unit = await sendAs(context.app, 'admin-1', { method: 'PUT', url: `/api/fiscal/v2/gas/contracts/${CONTRACT}/unit`, payload: {
      productId: PRODUCT, unitCode: 'INST-O10', installationType: '1', consumptionClass: '03', classDescription: null, serviceAddressCityIbge: '3550308',
      cClass: '0100101', meter: { equipmentType: '1', meterType: '3', serial: 'MED-SINT-O10' },
    } });
    expect(unit.statusCode, unit.body).toBe(200);
    const id = (JSON.parse(unit.body) as { data: { unit: { id: string } } }).data.unit.id;
    const url = `/api/fiscal/v2/gas/units/${id}/readings`;
    const body = { previousReadOn: '2026-11-01', previousDec: '1200.0000', readOn: '2026-12-01', currentDec: '1250.5000', correctionFactorDec: null,
      nextReadOn: '2027-01-02', idempotencyKey: 'leitura-fix-o10-SINTETICA-0001' };

    profile = custom(true);
    const own = await sendAs(context.app, 'admin-1', { method: 'POST', url, payload: body });
    expect({ status: own.statusCode, code: errorCode(own.body) }).toEqual({ status: 403, code: 'ACCESS_OWN_ONLY' });
    // Antes do corpo: corpo inválido também recebe o 403.
    expect(errorCode((await sendAs(context.app, 'admin-1', { method: 'POST', url, payload: { campoQueNaoExiste: true } })).body)).toBe('ACCESS_OWN_ONLY');

    profile = custom(false);
    const wide = await sendAs(context.app, 'admin-1', { method: 'POST', url, payload: body });
    expect(wide.statusCode, wide.body).toBe(201);
  });
});
