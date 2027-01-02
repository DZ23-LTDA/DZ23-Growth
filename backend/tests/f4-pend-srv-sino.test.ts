import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalBellRouteAccess } from '../api/src/access-control/route-inventory/f4-sino-fiscal.js';
import { inMemoryAuthorityDivergences } from '../api/src/fiscal/alerts/authority-divergences.js';
import { inMemorySalesWithoutDocument } from '../api/src/fiscal/alerts/sales-without-document.js';
import { inMemoryFiscalManifestationBackend, inMemoryFiscalReceivedBackend } from '../api/src/fiscal/received/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F4-PEND-SRV item 5 (I7): fontes do sino — vendas confirmadas sem nota viva (contador + primeiras N, "só os seus") e alertas
 * de manifestação das notas recebidas. A pendência da emissão automática já tem rota (GET /api/fiscal/v2/auto-issue/pendings,
 * `count`). A consulta no Postgres está em f4-pend-srv.integration.test.ts. Dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const MATRIZ = '00000000-0000-4000-8000-0000000000e1';
const alertId = (n: number) => `00000000-0000-4000-8000-0000000000c${n}`;
const receivedId = (n: number) => `00000000-0000-4000-8000-0000000000d${n}`;

type Note = {
  id: string; accessKey: string; due: string; manifestation: 'sem_manifestacao' | 'ciencia' | 'confirmacao'; providerStatus?: 'autorizada' | 'cancelada';
  scope?: { tenantId: string; companyId: string }; alerts: Array<{ id: string; threshold: 7 | 3 | 1; createdAt: string }>;
};
/*
 * FIX-O8 item 2: o sino só mostra alerta ACIONÁVEL — NF-e autorizada ainda sem manifestação conclusiva (sem manifestação ou só
 * ciência) e prazo não vencido na data civil do fuso do estabelecimento, pelo relógio injetado; do mais urgente ao mais recente.
 */
const NOTES: Note[] = [
  { id: receivedId(1), accessKey: '1'.repeat(44), due: '2026-12-22', manifestation: 'ciencia', alerts: [
    { id: alertId(1), threshold: 7, createdAt: '2026-12-15T09:00:00.000Z' }, { id: alertId(2), threshold: 3, createdAt: '2026-12-19T09:00:00.000Z' }] },
  { id: receivedId(2), accessKey: '2'.repeat(44), due: '2026-12-19', manifestation: 'sem_manifestacao', alerts: [{ id: alertId(3), threshold: 1, createdAt: '2026-12-18T09:00:00.000Z' }] },
  // Já manifestada de forma conclusiva: sai do sino.
  { id: receivedId(3), accessKey: '3'.repeat(44), due: '2026-12-25', manifestation: 'confirmacao', alerts: [{ id: alertId(4), threshold: 7, createdAt: '2026-12-18T09:00:00.000Z' }] },
  // Prazo vencido (18/12 no fuso de São Paulo): sai do sino.
  { id: receivedId(4), accessKey: '4'.repeat(44), due: '2026-12-18', manifestation: 'sem_manifestacao', alerts: [{ id: alertId(5), threshold: 1, createdAt: '2026-12-17T09:00:00.000Z' }] },
  // Cancelada pelo emissor: não há o que manifestar.
  { id: receivedId(5), accessKey: '5'.repeat(44), due: '2026-12-23', manifestation: 'sem_manifestacao', providerStatus: 'cancelada',
    alerts: [{ id: alertId(6), threshold: 7, createdAt: '2026-12-16T09:00:00.000Z' }] },
  // Outra empresa: RLS/escopo.
  { id: receivedId(6), accessKey: '6'.repeat(44), due: '2026-12-21', manifestation: 'sem_manifestacao', scope: { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' },
    alerts: [{ id: alertId(7), threshold: 3, createdAt: '2026-12-18T09:00:00.000Z' }] },
];

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});

async function fixture() {
  const sales = inMemorySalesWithoutDocument([
    { ...SCOPE, saleId: '00000000-0000-4000-8000-0000000000a1', number: '11', issueDate: '2026-12-10', totalCents: 15_000, partyName: 'Maria SINTETICA', ownerId: 'vendedor-1' },
    { ...SCOPE, saleId: '00000000-0000-4000-8000-0000000000a2', number: '12', issueDate: '2026-12-11', totalCents: 9_900, partyName: null, ownerId: 'dono-1' },
    { tenantId: SCOPE.tenantId, companyId: 'company-2', saleId: '00000000-0000-4000-8000-0000000000b1', number: '1', issueDate: '2026-12-11', totalCents: 1, partyName: 'Outra', ownerId: 'dono-1' },
  ]);
  const authorityDivergences = inMemoryAuthorityDivergences([
    { ...SCOPE, documentId: '00000000-0000-4000-8000-0000000000f1', type: 'nfse', number: '77', environment: 'producao', detectedAt: '2026-12-18T10:00:00.000Z', ownerId: 'vendedor-1' },
    { ...SCOPE, documentId: '00000000-0000-4000-8000-0000000000f2', type: 'nfse_nacional', number: '78', environment: 'producao', detectedAt: '2026-12-19T10:00:00.000Z', ownerId: 'dono-1' },
    { ...SCOPE, companyId: 'company-2', documentId: '00000000-0000-4000-8000-0000000000f3', type: 'nfse', number: '1', environment: 'producao', detectedAt: '2026-12-19T11:00:00.000Z', ownerId: 'dono-1' },
  ]);
  const received = inMemoryFiscalReceivedBackend({
    establishments: [{ ...SCOPE, id: MATRIZ, cnpj: '12345678000195', isHeadOffice: true, active: true, timeZone: 'America/Sao_Paulo' }],
  });
  const manifestationBackend = inMemoryFiscalManifestationBackend(received);
  for (const note of NOTES) {
    received.repository.rows.push({
      ...(note.scope ?? SCOPE), id: note.id, establishmentId: MATRIZ, providerId: 'open_notas_br', environment: 'simulacao', model: 'nfe', accessKey: note.accessKey, nsu: null,
      issuerCnpj: '45997418000153', issuerName: `Fornecedor ${note.id.slice(-2)} SINTETICO`, recipientCnpj: null, totalCents: 10_000, issuedAt: '2026-09-20T12:00:00.000Z',
      providerStatus: note.providerStatus ?? 'autorizada', payloadKind: 'resumo', manifestationStatus: note.manifestation, manifestationDeadline: null, xmlDownloaded: false,
      payableDocumentId: null, productImportId: null, firstSeenAt: '2026-09-20T12:00:00.000Z', lastSeenAt: '2026-09-20T12:00:00.000Z', createdBy: 'teste:sino',
    });
    for (const alert of note.alerts) {
      await manifestationBackend.repository.insertAlert(undefined, {
        id: alert.id, ...(note.scope ?? SCOPE), receivedId: note.id, thresholdDays: alert.threshold, dueDate: note.due, createdAt: alert.createdAt, createdBy: 'sistema:prazos-manifestacao',
      });
    }
  }
  // Relógio do serviço: 20/12 02:30 UTC = 19/12 23:30 em São Paulo (a nota que vence 19/12 ainda vale no fuso do estabelecimento).
  const clock = { now: () => new Date('2026-12-20T02:30:00.000Z') };
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalBell: { sales, authorityDivergences, manifestationBackend, clock } } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
  closers.push(() => context.close());
  const get = (actor: AccessTestMember, url: string) => sendAs(context.app, actor, { method: 'GET', url });
  return { app: context.app, sales, get };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F4-PEND-SRV item 5: rotas do sino', () => {
  it('as rotas estão registradas e no fragmento f4-sino-fiscal (e só elas)', async () => {
    const { app } = await fixture();
    const registered = app.routePolicyInventory.filter((route) => route.path.startsWith('/api/fiscal/v2/alerts') || route.path.startsWith('/api/fiscal/v2/sale-note-marks') || route.path === '/api/fiscal/v2/received/alerts')
      .filter((route) => route.method !== 'HEAD').map((route) => `${route.method} ${route.path}`).sort();
    expect(registered).toEqual(Object.keys(fiscalBellRouteAccess.routes).sort());
  });

  it('vendas sem nota: dono vê todas da empresa (contador + primeiras N); vendedor só as dele', async () => {
    const { get, sales } = await fixture();
    const all = await get('dono-1', '/api/fiscal/v2/alerts/sales-without-document?limit=1');
    expect(all.statusCode, all.body).toBe(200);
    expect(data(all)).toEqual({ count: 2, items: [expect.objectContaining({ saleId: '00000000-0000-4000-8000-0000000000a2', number: '12', totalCents: 9_900, partyName: null })] });
    const own = await get('vendedor-1', '/api/fiscal/v2/alerts/sales-without-document');
    expect(own.statusCode, own.body).toBe(200);
    expect(data(own)).toMatchObject({ count: 1, items: [{ saleId: '00000000-0000-4000-8000-0000000000a1', ownerId: 'vendedor-1' }] });
    expect(sales.calls.at(-1)).toMatchObject({ owner: 'vendedor-1', limit: 5 });
  });

  it('valor da autoridade diferente: dono vê todas da empresa, vendedor só as dele; filtro fora do formato → 400', async () => {
    const { get } = await fixture();
    const url = '/api/fiscal/v2/alerts/authority-divergences';
    const all = await get('dono-1', `${url}?limit=1`);
    expect(all.statusCode, all.body).toBe(200);
    expect(data(all)).toEqual({ count: 2, items: [{ documentId: '00000000-0000-4000-8000-0000000000f2', type: 'nfse_nacional', number: '78', environment: 'producao', detectedAt: '2026-12-19T10:00:00.000Z' }] });
    expect(data(await get('vendedor-1', url))).toMatchObject({ count: 1, items: [{ number: '77' }] });
    for (const query of ['limit=0', 'limit=51', 'extra=1']) expect((await get('dono-1', `${url}?${query}`)).statusCode, query).toBe(400);
  });

  it('vendas sem nota: filtro fora do formato → 400; perfil sem notas fiscais → 403', async () => {
    const { get } = await fixture();
    expect((await get('dono-1', '/api/fiscal/v2/alerts/sales-without-document?limit=0')).statusCode).toBe(400);
    expect((await get('dono-1', '/api/fiscal/v2/alerts/sales-without-document?extra=1')).statusCode).toBe(400);
    for (const url of ['/api/fiscal/v2/alerts/sales-without-document', '/api/fiscal/v2/alerts/authority-divergences', '/api/fiscal/v2/received/alerts']) {
      const denied = await get('atendente-1', url);
      expect(denied.statusCode, url).toBe(403);
      expect(errorCode(denied.body)).toMatch(/^ACCESS_/u);
    }
  });

  it('alertas de manifestação: só os acionáveis, do mais urgente ao mais recente, com o total (count)', async () => {
    const { get } = await fixture();
    const response = await get('dono-1', '/api/fiscal/v2/received/alerts');
    expect(response.statusCode, response.body).toBe(200);
    const body = data(response);
    expect(body.count).toBe(3);
    expect(body.alerts.map((alert: { id: string }) => alert.id)).toEqual([alertId(3), alertId(2), alertId(1)]);
    // Contrato do front (src/features/fiscal/received/): os mesmos campos de antes.
    expect(body.alerts[0]).toEqual({
      id: alertId(3), receivedId: receivedId(2), thresholdDays: 1, dueDate: '2026-12-19', createdAt: '2026-12-18T09:00:00.000Z',
      title: 'NF-e pendente de manifestação', accessKey: '2'.repeat(44), issuerName: 'Fornecedor d2 SINTETICO',
    });
  });

  it('alertas de manifestação: limit (1 a 200, padrão 50) corta a lista e mantém o total; fora da faixa → 400', async () => {
    const { get } = await fixture();
    const limited = await get('dono-1', '/api/fiscal/v2/received/alerts?limit=2');
    expect(limited.statusCode, limited.body).toBe(200);
    expect(data(limited)).toMatchObject({ count: 3 });
    expect(data(limited).alerts.map((alert: { id: string }) => alert.id)).toEqual([alertId(3), alertId(2)]);
    expect(data(await get('dono-1', '/api/fiscal/v2/received/alerts?limit=200')).alerts).toHaveLength(3);
    for (const query of ['limit=0', 'limit=201', 'limit=abc', 'limit=1.5', 'extra=1']) {
      expect((await get('dono-1', `/api/fiscal/v2/received/alerts?${query}`)).statusCode, query).toBe(400);
    }
  });

  it('sem sessão → 401', async () => {
    const { app } = await fixture();
    for (const url of ['/api/fiscal/v2/alerts/sales-without-document', '/api/fiscal/v2/alerts/authority-divergences', '/api/fiscal/v2/received/alerts']) {
      expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(401);
    }
  });
});
