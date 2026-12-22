import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalReceivedRouteAccess } from '../api/src/access-control/route-inventory/f4-notas-recebidas.js';
import { FiscalArchiveService, inMemoryFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { RECEIVED_MIN_INTERVAL_MS, inMemoryFiscalReceivedBackend } from '../api/src/fiscal/received/index.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  errorCode,
  presetAllows,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { MemoryArchiveStorage } from './helpers/fiscal-archive-fakes.js';
import { FakeReceivedClient, MATRIZ_CNPJ, fakeReceivedSource, receivedItem, receivedXml, supplierKey } from './helpers/fiscal-received-fakes.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-F1: rotas das notas recebidas, no app de teste sem banco (recurso `fiscal_received`).
 *   GET  /api/fiscal/v2/received           ver     lista com filtros e contadores "a manifestar" e "vence em 7 dias"
 *   GET  /api/fiscal/v2/received/:id       ver     detalhe (com os arquivos guardados, sem conteúdo)
 *   POST /api/fiscal/v2/received/capture   editar  captura agora (respeita o intervalo mínimo da fonte: 429)
 * Sessão → empresa → RBAC → perfil (403 ANTES de qualquer leitura) → zod → serviço. Desde a junção O4 o app.ts registra o plugin; o teste passa as dependências pela opção do app de teste.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const MATRIZ = '11111111-1111-4111-8111-1111111111f1';
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444';

function presetAccess(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

/** `overrides`: perfil pronto por pessoa de teste (ex.: o financeiro-1 com o perfil "Comprador"). */
async function buildFixture(options: { empty?: boolean; overrides?: Partial<Record<AccessTestMember, PresetProfileKey>> } = {}) {
  const clock = { at: new Date('2026-12-10T15:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const archiveBackend = inMemoryFiscalArchiveBackend({ issuance: inMemoryFiscalIssuanceBackend(), establishments: {} });
  const backend = inMemoryFiscalReceivedBackend({
    establishments: [{ ...SCOPE, id: MATRIZ, cnpj: MATRIZ_CNPJ, isHeadOffice: true, active: true }], archive: archiveBackend.repository,
  });
  const storage = new MemoryArchiveStorage(clock);
  const archive = new FiscalArchiveService({ backend: archiveBackend, storage, clock, received: backend.archivePort });
  const client = new FakeReceivedClient();
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };

  const fiscalReceived = { backend, archive, source: fakeReceivedSource(client), clock, audit };
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalReceived } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    const member = id as AccessTestMember;
    return presetAccess(options.overrides?.[member] ?? ACCESS_TEST_MEMBERS[member].preset);
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, clock, client, backend, events, send };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F4-F1: rotas das notas recebidas', () => {
  it('toda rota do plugin tem decisão no fragmento f4-notas-recebidas e vice-versa', async () => {
    const fixture = await buildFixture();
    const registered = fixture.app.routePolicyInventory
      // /:id/returns e /:id/returns/preview são do plugin da devolução (F4-E4, fragmento f4-devolucao); /:id/payable e /:id/payable-suggestion,
      // da conta a pagar sugerida (F4-F3, fragmento f4-recebidas-a-pagar); /:id/product-import, da importação de produtos (F4-F3 I4, FIX-O8 item 16).
      .filter((route) => route.method !== 'HEAD' && route.path.startsWith('/api/fiscal/v2/received') && route.path !== '/api/fiscal/v2/received/alerts' /* F4-PEND-SRV: sino, fragmento f4-sino-fiscal */ && !/\/:id\/(returns(\/preview)?|payable(-suggestion)?|product-import)$/u.test(route.path))
      .map((route) => `${route.method} ${route.path}`).sort();
    expect(registered).toEqual(Object.keys(fiscalReceivedRouteAccess.routes).sort());
    // F4-F2 acrescenta as rotas da manifestação (conferidas em fiscal-manifestation-endpoint.test.ts).
    expect(registered).toEqual(expect.arrayContaining(['GET /api/fiscal/v2/received', 'GET /api/fiscal/v2/received/:id', 'POST /api/fiscal/v2/received/capture']));
  });

  it('comprador vê; atendente 403', async () => {
    const fixture = await buildFixture({ overrides: { 'financeiro-1': 'comprador' } });
    fixture.client.page(null, { items: [receivedItem(1)] });
    const capture = await fixture.send('financeiro-1', 'POST', '/api/fiscal/v2/received/capture', { establishmentId: MATRIZ });
    expect(capture.statusCode).toBe(200);
    const list = await fixture.send('financeiro-1', 'GET', '/api/fiscal/v2/received');
    expect(list.statusCode).toBe(200);
    expect(data(list)).toMatchObject({ total: 1, counters: { toManifest: 1, dueIn7Days: 0 } });
    const id = data(list).items[0].id as string;
    expect((await fixture.send('financeiro-1', 'GET', `/api/fiscal/v2/received/${id}`)).statusCode).toBe(200);

    for (const url of ['/api/fiscal/v2/received', `/api/fiscal/v2/received/${id}`]) {
      const denied = await fixture.send('atendente-1', 'GET', url);
      expect(denied.statusCode, url).toBe(403);
      expect(errorCode(denied.body), url).toMatch(/^ACCESS_/u);
    }
    const deniedCapture = await fixture.send('atendente-1', 'POST', '/api/fiscal/v2/received/capture', { establishmentId: MATRIZ });
    expect(deniedCapture.statusCode).toBe(403);
  });

  it('matriz de perfis: ver com fiscal_received.view; capturar com fiscal_received.edit', async () => {
    const fixture = await buildFixture();
    for (const member of Object.keys(ACCESS_TEST_MEMBERS) as AccessTestMember[]) {
      const list = await fixture.send(member, 'GET', '/api/fiscal/v2/received');
      expect(list.statusCode, member).toBe(presetAllows(member, 'fiscal_received', 'view') ? 200 : 403);
      const capture = await fixture.send(member, 'POST', '/api/fiscal/v2/received/capture', { establishmentId: UNKNOWN_ID });
      // Com permissão: o estabelecimento desconhecido dá 404 (passou do perfil); sem: 403 antes do corpo.
      expect(capture.statusCode, member).toBe(presetAllows(member, 'fiscal_received', 'edit') ? 404 : 403);
    }
  });

  it('FIX-O13 (item 4): quem manifesta (comprador, sem ver as configurações fiscais) lista os estabelecimentos da captura e faz a 1ª busca', async () => {
    const fixture = await buildFixture({ overrides: { 'financeiro-1': 'comprador' } });
    // O comprador não vê as configurações fiscais (a lista de estabelecimentos de lá é recusada)…
    expect(PRESET_PROFILES.comprador.grants.some((grant) => grant.resource === 'fiscal_setup')).toBe(false);
    expect((await fixture.send('financeiro-1', 'GET', '/api/establishments')).statusCode).toBe(403);
    const targets = await fixture.send('financeiro-1', 'GET', '/api/fiscal/v2/received/capture-targets');
    expect(targets.statusCode).toBe(200);
    // …mas recebe os estabelecimentos que a captura consulta (só id, CNPJ e matriz), e a 1ª busca sai sem nota nenhuma na lista.
    expect(data(targets)).toEqual({ establishments: [{ id: MATRIZ, cnpj: MATRIZ_CNPJ, isHeadOffice: true }] });
    fixture.client.page(null, { items: [receivedItem(1)] });
    const capture = await fixture.send('financeiro-1', 'POST', '/api/fiscal/v2/received/capture', { establishmentId: data(targets).establishments[0].id });
    expect(capture.statusCode).toBe(200);
    // Mesmo portão da captura: fiscal_received editar (antes de ler), para cada perfil pronto.
    for (const member of Object.keys(ACCESS_TEST_MEMBERS) as AccessTestMember[]) {
      const response = await fixture.send(member, 'GET', '/api/fiscal/v2/received/capture-targets');
      expect(response.statusCode, member).toBe(presetAllows(member, 'fiscal_received', 'edit') ? 200 : 403);
    }
  });

  it('captura respeita o intervalo mínimo (429 com Retry-After) e grava a trilha', async () => {
    const fixture = await buildFixture();
    const item = receivedItem(1, { payloadKind: 'completo' });
    fixture.client.page(null, { items: [item] });
    fixture.client.xml.set(item.accessKey, receivedXml(item));
    const first = await fixture.send('contador-1', 'POST', '/api/fiscal/v2/received/capture', { establishmentId: MATRIZ });
    expect(first.statusCode).toBe(200);
    expect(data(first).report).toMatchObject({ inserted: 1, xmlStored: 1, complete: true });
    const again = await fixture.send('contador-1', 'POST', '/api/fiscal/v2/received/capture', { establishmentId: MATRIZ });
    expect([again.statusCode, errorCode(again.body)]).toEqual([429, 'FISCAL_RECEIVED_TOO_SOON']);
    expect(Number(again.headers['retry-after'])).toBe(RECEIVED_MIN_INTERVAL_MS / 1000);
    expect(fixture.events.map((event) => event.action)).toContain('fiscal_received.captured');
    expect(fixture.events.map((event) => event.action)).toContain('fiscal.file.stored');

    const list = data(await fixture.send('contador-1', 'GET', '/api/fiscal/v2/received?model=nfe&limit=10'));
    const detail = data(await fixture.send('contador-1', 'GET', `/api/fiscal/v2/received/${list.items[0].id}`));
    expect(detail.received).toMatchObject({ accessKey: item.accessKey, xmlDownloaded: true, establishmentId: MATRIZ });
    expect(detail.received.files[0]).toMatchObject({ kind: 'xml_recebido' });
    expect(detail.received.files[0]).not.toHaveProperty('objectKey');
  });

  it('validação: id malformado 400, desconhecido 404, corpo/filtro inválido 400', async () => {
    const fixture = await buildFixture();
    expect((await fixture.send('dono-1', 'GET', '/api/fiscal/v2/received/nao-e-uuid')).statusCode).toBe(400);
    const unknown = await fixture.send('dono-1', 'GET', `/api/fiscal/v2/received/${UNKNOWN_ID}`);
    expect([unknown.statusCode, errorCode(unknown.body)]).toEqual([404, 'FISCAL_RECEIVED_NOT_FOUND']);
    expect((await fixture.send('dono-1', 'POST', '/api/fiscal/v2/received/capture', {})).statusCode).toBe(400);
    expect((await fixture.send('dono-1', 'POST', '/api/fiscal/v2/received/capture', { establishmentId: MATRIZ, extra: 1 })).statusCode).toBe(400);
    expect((await fixture.send('dono-1', 'GET', '/api/fiscal/v2/received?model=mdfe')).statusCode).toBe(400);
    expect((await fixture.send('dono-1', 'GET', '/api/fiscal/v2/received?limit=500')).statusCode).toBe(400);
  });

  it('sem perfil (acesso vazio) → 403 antes de qualquer leitura', async () => {
    const fixture = await buildFixture({ empty: true });
    expect((await fixture.send('contador-1', 'GET', '/api/fiscal/v2/received')).statusCode).toBe(403);
    expect(fixture.backend.repository.reads).toBe(0);
  });
});

/*
 * FIX-O7 lote A (G-05, servidor): a tela "Notas para dar entrada" de Compras pede no SERVIDOR só as notas aptas (NF-e,
 * autorizada, ainda sem entrada) com o total, em vez de filtrar no navegador uma página fixa de 50.
 *   GET /api/fiscal/v2/received?model=nfe&providerStatus=autorizada&entered=nao   (`providerStatus` = o mesmo filtro de `status`)
 * "Já com entrada" = a chave tem entrada de estoque pela nota (`purchase_xml_entries`, qualquer tipo) ou importação de produtos
 * do caminho antigo. Sem os parâmetros novos, a tela da F4 continua igual.
 */
describe('FIX-O7 (G-05): filtros da lista de notas recebidas para a entrada de compras', () => {
  it('model=nfe&providerStatus=autorizada&entered=nao devolve só a NF-e autorizada sem entrada, com total 1', async () => {
    const fixture = await buildFixture();
    const apta = receivedItem(1);
    const cte = receivedItem(2, { model: 'cte', accessKey: supplierKey(2, '57') });
    const comEntrada = receivedItem(3);
    const cancelada = receivedItem(4, { providerStatus: 'cancelada' });
    fixture.client.page(null, { items: [apta, cte, comEntrada, cancelada] });
    expect((await fixture.send('dono-1', 'POST', '/api/fiscal/v2/received/capture', { establishmentId: MATRIZ })).statusCode).toBe(200);
    fixture.backend.repository.xmlEntries.push({ ...SCOPE, accessKey: comEntrada.accessKey });

    const all = data(await fixture.send('dono-1', 'GET', '/api/fiscal/v2/received'));
    expect(all.total).toBe(4);
    const apt = data(await fixture.send('dono-1', 'GET', '/api/fiscal/v2/received?model=nfe&providerStatus=autorizada&entered=nao&limit=50&offset=0'));
    expect(apt.total).toBe(1);
    expect(apt.items.map((item: { accessKey: string }) => item.accessKey)).toEqual([apta.accessKey]);
    // entered=sim: só a que já tem entrada; providerStatus e status são o mesmo filtro.
    const entered = data(await fixture.send('dono-1', 'GET', '/api/fiscal/v2/received?entered=sim'));
    expect([entered.total, entered.items[0].accessKey]).toEqual([1, comEntrada.accessKey]);
    expect(data(await fixture.send('dono-1', 'GET', '/api/fiscal/v2/received?status=autorizada&entered=nao')).total).toBe(2);
    expect(data(await fixture.send('dono-1', 'GET', '/api/fiscal/v2/received?providerStatus=autorizada&entered=nao')).total).toBe(2);
  });

  it('entrada de OUTRA empresa com a mesma chave não tira a nota da lista; valores inválidos → 400', async () => {
    const fixture = await buildFixture();
    const apta = receivedItem(1);
    fixture.client.page(null, { items: [apta] });
    expect((await fixture.send('dono-1', 'POST', '/api/fiscal/v2/received/capture', { establishmentId: MATRIZ })).statusCode).toBe(200);
    fixture.backend.repository.xmlEntries.push({ tenantId: ACCESS_TEST_TENANT, companyId: 'company-2', accessKey: apta.accessKey });
    expect(data(await fixture.send('dono-1', 'GET', '/api/fiscal/v2/received?entered=nao')).total).toBe(1);
    for (const query of ['entered=talvez', 'providerStatus=xpto', 'status=autorizada&providerStatus=cancelada']) {
      const response = await fixture.send('dono-1', 'GET', `/api/fiscal/v2/received?${query}`);
      expect([response.statusCode, errorCode(response.body)], query).toEqual([400, 'VALIDATION_ERROR']);
    }
  });
});
