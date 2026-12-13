import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalReceivedRouteAccess } from '../api/src/access-control/route-inventory/f4-notas-recebidas.js';
import { FiscalArchiveService, inMemoryFiscalArchiveBackend } from '../api/src/fiscal/archive/index.js';
import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { inMemoryFiscalReceivedBackend, readReceivedReformTaxes } from '../api/src/fiscal/received/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { MemoryArchiveStorage } from './helpers/fiscal-archive-fakes.js';
import { FakeReceivedClient, MATRIZ_CNPJ, fakeReceivedSource, receivedItem, receivedXml, supplierKey } from './helpers/fiscal-received-fakes.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F4-SRV-TELAS (F): notas recebidas com o IBS e a CBS destacados LIDOS DO XML guardado (grupo IBSCBSTot do leiaute da
 * NF-e, NT 2025.002 — gIBS/vIBS e gCBS/vCBS), filtro hasXml e soma por fornecedor no período só de recebidas com XML
 * (informativo: o crédito depende da apuração). App de teste sem banco; dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const MATRIZ = '11111111-1111-4111-8111-1111111111f1';
const FORNECEDOR_B = '98765432000198';

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

/** XML de NF-e SINTETICO com o grupo de totais da Reforma (valores em reais, como no leiaute). */
function withReform(xml: Uint8Array, vIBS: string, vCBS: string): Uint8Array {
  const block = `<IBSCBSTot><vBCIBSCBS>100.00</vBCIBSCBS><gIBS><gIBSUF><vDif>0.00</vDif><vDevTrib>0.00</vDevTrib><vIBSUF>${vIBS}</vIBSUF></gIBSUF>`
    + `<gIBSMun><vDif>0.00</vDif><vDevTrib>0.00</vDevTrib><vIBSMun>0.00</vIBSMun></gIBSMun><vIBS>${vIBS}</vIBS><vCredPres>0.00</vCredPres></gIBS>`
    + `<gCBS><vDif>0.00</vDif><vDevTrib>0.00</vDevTrib><vCBS>${vCBS}</vCBS><vCredPres>0.00</vCredPres></gCBS></IBSCBSTot>`;
  return new TextEncoder().encode(new TextDecoder().decode(xml).replace('</infNFe>', `<total>${block}</total></infNFe>`));
}

/** O que as rotas devolvem (só o que os testes leem). */
type ReceivedData = { items: Array<{ accessKey: string; reformTaxes: unknown }>; informative: boolean; totals: unknown };

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture() {
  const clock = { at: new Date('2026-12-10T15:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const archiveBackend = inMemoryFiscalArchiveBackend({ issuance: inMemoryFiscalIssuanceBackend(), establishments: {} });
  const backend = inMemoryFiscalReceivedBackend({
    establishments: [{ ...SCOPE, id: MATRIZ, cnpj: MATRIZ_CNPJ, isHeadOffice: true, active: true }], archive: archiveBackend.repository,
  });
  const archive = new FiscalArchiveService({ backend: archiveBackend, storage: new MemoryArchiveStorage(clock), clock, received: backend.archivePort });
  const client = new FakeReceivedClient();
  const audit: AuditSink = { record: async () => undefined };
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalReceived: { backend, archive, source: fakeReceivedSource(client), clock, audit } } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
  fixtures.push({ close: () => context.close() });
  const send = async (actor: AccessTestMember, method: 'GET' | 'POST', url: string, payload?: unknown) => {
    const response = await sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
    return { status: response.statusCode, body: JSON.parse(response.body) as { data: ReceivedData; error?: { code: string } } };
  };
  return { client, backend, send };
}

/** Três recebidas: A1 com XML e Reforma; A2 com XML sem o grupo; B1 só resumo (sem XML). */
async function capturedThree(fixture: Awaited<ReturnType<typeof buildFixture>>) {
  const a1 = receivedItem(1, { payloadKind: 'completo', totalCents: 10_000 });
  const a2 = receivedItem(2, { payloadKind: 'completo', totalCents: 20_000 });
  const b1 = receivedItem(3, { payloadKind: 'resumo', totalCents: 30_000, issuerCnpj: FORNECEDOR_B, accessKey: supplierKey(3, '55', FORNECEDOR_B), issuerName: 'Outro SINTETICO' });
  fixture.client.page(null, { items: [a1, a2, b1] });
  fixture.client.xml.set(a1.accessKey, withReform(receivedXml(a1), '0.10', '0.90'));
  fixture.client.xml.set(a2.accessKey, receivedXml(a2));
  const capture = await fixture.send('admin-1', 'POST', '/api/fiscal/v2/received/capture', { establishmentId: MATRIZ });
  expect(capture.status).toBe(200);
  return { a1, a2, b1 };
}

describe('F4-SRV-TELAS F: IBS/CBS lido do XML da nota recebida', () => {
  it('leitor do XML: soma gIBS/vIBS e gCBS/vCBS do IBSCBSTot em centavos; sem o grupo → null', () => {
    const xml = withReform(receivedXml(receivedItem(9)), '12.34', '56.78');
    expect(readReceivedReformTaxes(xml)).toEqual({ ibsCents: 1_234, cbsCents: 5_678 });
    expect(readReceivedReformTaxes(receivedXml(receivedItem(9)))).toBeNull();
  });

  it('a lista traz o IBS/CBS de cada recebida (lido / sem destaque / não lido) e filtra hasXml', async () => {
    const fixture = await buildFixture();
    const { a1, a2, b1 } = await capturedThree(fixture);
    const all = await fixture.send('admin-1', 'GET', '/api/fiscal/v2/received');
    expect(all.status).toBe(200);
    const byKey = new Map(all.body.data.items.map((item) => [item.accessKey, item.reformTaxes]));
    expect(byKey.get(a1.accessKey)).toEqual({ status: 'lido', ibsCents: 10, cbsCents: 90 });
    expect(byKey.get(a2.accessKey)).toEqual({ status: 'sem_destaque', ibsCents: null, cbsCents: null });
    expect(byKey.get(b1.accessKey)).toEqual({ status: 'nao_lido', ibsCents: null, cbsCents: null });

    const withXml = await fixture.send('admin-1', 'GET', '/api/fiscal/v2/received?hasXml=true');
    expect(withXml.body.data.items.map((item) => item.accessKey).sort()).toEqual([a1.accessKey, a2.accessKey].sort());
    const withoutXml = await fixture.send('admin-1', 'GET', '/api/fiscal/v2/received?hasXml=false');
    expect(withoutXml.body.data.items.map((item) => item.accessKey)).toEqual([b1.accessKey]);
  });
});

describe('F4-SRV-TELAS F: soma por fornecedor no período', () => {
  it('soma só recebidas com XML, por CNPJ do emitente, com o total geral; informativa', async () => {
    const fixture = await buildFixture();
    await capturedThree(fixture);
    const response = await fixture.send('admin-1', 'GET', '/api/fiscal/v2/received/suppliers?from=2026-12-01&to=2026-12-31');
    expect(response.status).toBe(200);
    expect(response.body.data.informative).toBe(true);
    expect(response.body.data.items).toEqual([
      { issuerCnpj: receivedItem(1).issuerCnpj, issuerName: 'Fornecedor SINTETICO Ltda', documents: 2, totalCents: 30_000, ibsCents: 10, cbsCents: 90, unreadDocuments: 0 },
    ]);
    expect(response.body.data.totals).toEqual({ documents: 2, totalCents: 30_000, ibsCents: 10, cbsCents: 90, unreadDocuments: 0 });
    const outside = await fixture.send('admin-1', 'GET', '/api/fiscal/v2/received/suppliers?from=2026-11-01&to=2026-11-30');
    expect(outside.body.data.items).toEqual([]);
  });

  it('FIX-CODEX-O6 D1: nunca soma ambientes; sem pedido soma o mais real presente e diz qual; com pedido, só ele; inválido → 400', async () => {
    const fixture = await buildFixture();
    await capturedThree(fixture);
    const captured = fixture.backend.repository.rows;
    expect(new Set(captured.map((row) => row.environment))).toEqual(new Set(['simulacao']));
    // Uma recebida SINTETICA de produção do mesmo fornecedor, com XML e IBS/CBS lido.
    const source = captured.find((row) => row.xmlDownloaded && row.reformRead)!;
    captured.push({ ...structuredClone(source), id: '11111111-2222-4333-8444-555555555555', environment: 'producao', accessKey: supplierKey(7), totalCents: 70_000,
      reformRead: { ibsCents: 700, cbsCents: 7_000 } });
    type Totals = { environment: string | null; otherEnvironments: string[]; totals: { documents: number; totalCents: number; ibsCents: number; cbsCents: number } };

    const chosen = await fixture.send('admin-1', 'GET', '/api/fiscal/v2/received/suppliers?from=2026-12-01&to=2026-12-31');
    expect(chosen.status).toBe(200);
    const production = chosen.body.data as unknown as Totals;
    expect(production.environment).toBe('producao');
    expect(production.otherEnvironments).toEqual(['simulacao']);
    expect(production.totals).toMatchObject({ documents: 1, totalCents: 70_000, ibsCents: 700, cbsCents: 7_000 });

    const simulation = (await fixture.send('admin-1', 'GET', '/api/fiscal/v2/received/suppliers?environment=simulacao')).body.data as unknown as Totals;
    expect(simulation.environment).toBe('simulacao');
    expect(simulation.otherEnvironments).toEqual(['producao']);
    expect(simulation.totals).toMatchObject({ documents: 2, totalCents: 30_000, ibsCents: 10, cbsCents: 90 });

    expect((await fixture.send('admin-1', 'GET', '/api/fiscal/v2/received/suppliers?environment=teste')).status).toBe(400);
    const nothing = (await fixture.send('admin-1', 'GET', '/api/fiscal/v2/received/suppliers?from=2026-11-01&to=2026-11-30')).body.data as unknown as Totals;
    expect(nothing.environment).toBeNull();
    expect(nothing.otherEnvironments).toEqual([]);
  });

  it('mesma permissão da lista (fiscal_received: ver) e fragmento do inventário com a rota', async () => {
    const fixture = await buildFixture();
    for (const member of Object.keys(ACCESS_TEST_MEMBERS) as AccessTestMember[]) {
      const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
      const allowed = profile.isOwner || profile.grants.some((grant) => grant.resource === 'fiscal_received' && grant.actions.includes('view'));
      const response = await fixture.send(member, 'GET', '/api/fiscal/v2/received/suppliers');
      expect(response.status, member).toBe(allowed ? 200 : 403);
    }
    expect(Object.keys(fiscalReceivedRouteAccess.routes)).toContain('GET /api/fiscal/v2/received/suppliers');
  });
});
