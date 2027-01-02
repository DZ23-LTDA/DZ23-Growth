import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresFiscalReturnBackend } from '../api/src/fiscal/events/returns/index.js';
import { postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerFiscalReturnRoutes } from '../api/src/plugins/fiscal-returns.js';
import { validEnv } from './helpers/env.js';
import { JANUARY, januaryHarness, reformOf } from './helpers/fiscal-january-harness.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { AccessGrant } from '../api/src/access-control/access.types.js';
import type { JanuaryHarness } from './helpers/fiscal-january-harness.js';

/*
 * R27-JAN no Postgres real (banco descartável dz23_r27jan*): o que as devoluções vivas já copiaram da original é lido do cálculo gravado
 * (`fiscal_return_requests` × `fiscal_documents` × `fiscal_tax_calculations`), sob RLS e com a trava por original. A venda e os cadastros
 * são em memória; prévia, cálculo, emissão, devolução e cancelamento são os de produção. A trava é aberta só neste teste. SINTETICO.
 */
vi.mock('../data/liberacao-fiscal/reforma-2027.json', async (original) => {
  const real = (await original<{ default: Record<string, unknown> }>()).default;
  return { default: { ...real, liberacoesOperacaoAnterior: ['devolucao', 'complementar'].map((operacao) => ({ operacao, contribuinte: 'lucro_presumido', modelo: 'nfe',
    emissores: ['open_notas_br'], evidencia: 'SO NESTE TESTE', liberadoEm: '2026-12-22', validaAte: '2027-02-28' })) } };
});

const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

describeWithDatabase('R27-JAN: devolução e complementar de janeiro no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const scope = { tenantId: randomUUID(), companyId: randomUUID() };
  const stranger = { tenantId: scope.tenantId, companyId: randomUUID() };
  let database: DatabaseService;

  const harness = () => januaryHarness(scope, { storage: { documents: postgresFiscalIssuanceBackend(database), returns: postgresFiscalReturnBackend(database),
    calculations: new PostgresTaxCalculationRepository() } });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO R27-JAN', 'active')", [scope.tenantId, `tenant-r27jan-${scope.tenantId}`]);
    for (const companyId of [scope.companyId, stranger.companyId]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO R27-JAN', 'active')", [companyId, scope.tenantId, `company-r27jan-${companyId}`]);
    }
    await admin.query(`INSERT INTO company_establishments (id, tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, $3, true, 'Matriz SINTETICO', '12345678000195', 'America/Sao_Paulo', 'teste:r27-jan')`, [MATRIZ, scope.tenantId, scope.companyId]);
  });

  afterAll(async () => {
    const tables = ['accounting_events', 'fiscal_return_requests', 'fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events'];
    await admin.query('BEGIN').catch(() => undefined);
    try {
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [scope.tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    for (const table of ['company_establishments', 'companies']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [scope.tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [scope.tenantId]).catch(() => undefined);
    await database?.shutdown();
    await admin.end();
  });

  const sum = (parts: Array<ReturnType<typeof reformOf>>) => parts[0]!.map((line, index) => ({ taxKind: line.taxKind, baseCents: parts.reduce((total, part) => total + part[index]!.baseCents, 0),
    amountCents: parts.reduce((total, part) => total + part[index]!.amountCents, 0) }));
  const totals = (taxes: ReturnType<typeof reformOf>) => taxes.map(({ taxKind, baseCents, amountCents }) => ({ taxKind, baseCents, amountCents }));

  it('três parciais, com a do meio cancelada e refeita, somam exatamente a original; o banco devolve o que cada uma copiou', async () => {
    const h = await harness();
    const { document, items, taxes } = await h.invoiced({ items: [{ itemId: h.mesa.id, quantity: '7', unitPriceCents: 33_333 }], freightCents: 1_001 });
    const itemId = items[0]!;
    h.at(JANUARY);
    const first = await h.giveBack(document.id, [{ itemId, quantity: '2' }]);
    const second = await h.giveBack(document.id, [{ itemId, quantity: '3' }]);
    await h.cancel(second.document.id);
    const third = await h.giveBack(document.id, [{ itemId, quantity: '1' }]);
    const last = await h.giveBack(document.id, [{ itemId, quantity: '4' }]);
    const live = [first, third, last].map((entry) => reformOf(entry.taxes[itemId]!));
    expect(sum(live)).toEqual(totals(reformOf(taxes[itemId]!)));

    const original = { documentId: document.id, receivedId: null };
    const read = await h.returnsBackend.transaction(scope, (tx) => h.returnsBackend.requests.liveReturnedLines(tx, scope, original, null));
    expect(read.map((line) => [line.quantity, line.mirrored?.baseCents]).sort()).toEqual([['1', live[1]![0]!.baseCents], ['2', live[0]![0]!.baseCents], ['4', live[2]![0]!.baseCents]].sort());
    // Outra empresa não vê nada da original (RLS).
    await expect(h.returnsBackend.transaction(stranger, (tx) => h.returnsBackend.requests.liveReturnedLines(tx, stranger, original, null))).resolves.toEqual([]);
  });

  it('5,507 unidades a R$ 13,33 em quatro partes, com desconto e frete e a segunda cancelada e refeita: volta exatamente o que foi pago, lido do banco', async () => {
    const h = await harness();
    const { document, items } = await h.invoiced({ items: [{ itemId: h.mesa.id, quantity: '5.507', unitPriceCents: 1_333, discountCents: 101 }], freightCents: 1_001 });
    const itemId = items[0]!;
    const first = await h.giveBack(document.id, [{ itemId, quantity: '1.836' }]);
    const second = await h.giveBack(document.id, [{ itemId, quantity: '1.1' }]);
    const third = await h.giveBack(document.id, [{ itemId, quantity: '0.735' }]);
    await h.cancel(second.document.id);
    const last = await h.giveBack(document.id, [{ itemId, quantity: '2.936' }]);
    const read = await h.returnsBackend.transaction(scope, (tx) => h.returnsBackend.requests.liveReturnedLines(tx, scope, { documentId: document.id, receivedId: null }, null));
    const total = (pick: (line: NonNullable<(typeof read)[number]['taken']>) => number) => read.reduce((amount, line) => amount + pick(line.taken!), 0);
    expect([total((line) => line.grossCents), total((line) => line.discountCents!), total((line) => line.header.freightCents)]).toEqual([7_341, 101, 1_001]);
    expect([first, third, last].reduce((amount, entry) => amount + entry.document.totals.documentCents, 0)).toBe(document.totals.documentCents);
    expect(document.totals.documentCents).toBe(8_241);
  });

  it('parcial de dezembro refaz a conta e não é lida como cópia; a de janeiro leva o resto da base da original', async () => {
    const h = await harness();
    const { document, items, taxes } = await h.invoiced({ items: [{ itemId: h.mesa.id, quantity: '5', unitPriceCents: 100_000 }] });
    const itemId = items[0]!;
    await h.giveBack(document.id, [{ itemId, quantity: '1' }]);
    const read = await h.returnsBackend.transaction(scope, (tx) => h.returnsBackend.requests.liveReturnedLines(tx, scope, { documentId: document.id, receivedId: null }, null));
    // CBS e IBS não foram copiados (mirrored); o ICMS foi, também em 2026 (R-27-34).
    expect(read).toEqual([{ itemId, quantity: '1', mirroredTaxes: [{ taxKind: 'icms', baseCents: 100_000 }],
      taken: { grossCents: 100_000, discountCents: 0, header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 }, onTop: {} } }]);
    h.at(JANUARY);
    const rest = await h.giveBack(document.id, [{ itemId, quantity: '4' }]);
    const base = reformOf(taxes[itemId]!)[0]!.baseCents;
    expect(reformOf(rest.taxes[itemId]!)[0]!.baseCents).toBe(base - Math.round(base / 5));
  });

  /** A rota de verdade sobre o serviço do cenário: `quem` é o cabeçalho; cada pessoa tem a empresa e o perfil dela. */
  async function overHttp(h: JanuaryHarness) {
    const fiscal = (actions: AccessGrant['actions'], ownOnly = false) => [{ resource: 'fiscal', actions, ownOnly }] as AccessGrant[];
    const access = new InMemoryAccessRepository();
    const people: Record<string, { target: typeof scope; grants: AccessGrant[] }> = {
      emite: { target: scope, grants: fiscal(['view', 'create']) }, soVe: { target: scope, grants: fiscal(['view']) }, semFiscal: { target: scope, grants: [] },
      soOsSeus: { target: scope, grants: fiscal(['view', 'create'], true) }, outraEmpresa: { target: stranger, grants: fiscal(['view', 'create']) },
    };
    for (const [userId, { target, grants }] of Object.entries(people)) {
      access.addMember(target, { userId, companyRole: 'operator', tenantRole: 'operator', accessProfileId: access.addProfile(target, { name: userId, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } }) });
    }
    const app = Fastify();
    app.decorateRequest('authenticated', false);
    for (const name of ['actor', 'membershipContext', 'authContext'] as const) app.decorateRequest(name, undefined);
    app.decorate('access', new AccessService(access));
    app.decorate('config', ConfigService.fromEnv(validEnv()));
    app.addHook('onRequest', async (request) => {
      const id = String(request.headers['x-quem'] ?? '');
      const person = people[id];
      if (!person) return;
      const { tenantId, companyId } = person.target;
      const role = 'operator';
      request.authenticated = true;
      request.actor = { id, role, tenantId, companyId, companyIds: [companyId] } as FastifyRequest['actor'];
      request.membershipContext = { actorId: id, tenantId, companyId, tenantRole: role, companyRole: role, status: 'active', allowedCompanyIds: [companyId], allowedBusinessUnitIds: [], roles: [role],
        tenantMembership: { tenantId, actorId: id, role, status: 'active' }, companyMembership: { tenantId, companyId, actorId: id, role, status: 'active' } } as unknown as FastifyRequest['membershipContext'];
    });
    await registerErrorHandlerPlugin(app);
    await registerFiscalReturnRoutes(app, { services: { returns: h.returns, complementary: h.complementary }, audit: new AuditTrailService({ repository: new InMemoryAuditTrailStore(), nodeEnv: 'test' }) });
    await app.ready();
    const preview = async (quem: string | null, documentId: string, lines: Array<{ itemId: string; quantity: string }>) => {
      const response = await app.inject({ method: 'POST', url: `/api/fiscal/v2/documents/${documentId}/returns/preview`, headers: quem ? { 'x-quem': quem } : {}, payload: { lines } });
      const body = response.json() as { data?: { preview?: { closing?: { paidCents: number; returnedCents: number; rounding: boolean }; preview: { result: { totals: { documentCents: number } } } } }; error?: { code: string } };
      return { status: response.statusCode, code: body.error?.code, seen: body.data?.preview, text: response.body };
    };
    return { preview, close: () => app.close() };
  }

  it('prévia pela rota, nota devolvida em quatro partes: a última mostra o pago, a soma das notas vivas e a diferença; quem não pode devolver e outra empresa não recebem valor nenhum', async () => {
    const h = await januaryHarness(scope, { sale: { ipi: { cst: '50', useTipi: true } }, storage: { documents: postgresFiscalIssuanceBackend(database), returns: postgresFiscalReturnBackend(database),
      calculations: new PostgresTaxCalculationRepository() } });
    const { document, items } = await h.invoiced({ items: [{ itemId: h.mesa.id, quantity: '7', unitPriceCents: 33_333 }] });
    const itemId = items[0]!;
    const parts = [await h.giveBack(document.id, [{ itemId, quantity: '2' }]), await h.giveBack(document.id, [{ itemId, quantity: '1' }])];
    // Feita e cancelada: não conta na soma.
    const mistake = await h.giveBack(document.id, [{ itemId, quantity: '3' }]);
    await h.cancel(mistake.document.id);
    parts.push(await h.giveBack(document.id, [{ itemId, quantity: '3' }]));
    const http = await overHttp(h);
    try {
      const rest = [{ itemId, quantity: '1' }];
      const last = await http.preview('emite', document.id, rest);
      expect(last.status, last.text).toBe(200);
      const paidCents = document.totals.documentCents;
      const returnedCents = parts.reduce((sum, part) => sum + part.document.totals.documentCents, 0) + last.seen!.preview.result.totals.documentCents;
      expect(last.seen!.closing).toEqual({ paidCents, returnedCents, rounding: false });
      // O IPI cobrado na venda não volta nestas notas: a diferença é ele, e a tela a mostra antes de confirmar.
      const ipiCents = (await h.taxesOf(document.id))[itemId]!.filter((tax) => tax.taxKind === 'ipi').reduce((sum, tax) => sum + tax.amountCents, 0);
      expect(ipiCents).toBeGreaterThan(0);
      expect(paidCents - returnedCents).toBe(ipiCents);

      const refused = { semSessao: await http.preview(null, document.id, rest), soVe: await http.preview('soVe', document.id, rest), semFiscal: await http.preview('semFiscal', document.id, rest),
        soOsSeus: await http.preview('soOsSeus', document.id, rest), outraEmpresa: await http.preview('outraEmpresa', document.id, rest) };
      expect(Object.fromEntries(Object.entries(refused).map(([quem, { status, code }]) => [quem, [status, code]]))).toEqual({ semSessao: [401, 'AUTH_REQUIRED'], soVe: [403, 'ACCESS_ACTION_DENIED'],
        semFiscal: [403, 'ACCESS_ACTION_DENIED'], soOsSeus: [404, 'FISCAL_RETURN_ORIGINAL_NOT_FOUND'], outraEmpresa: [404, 'FISCAL_RETURN_ORIGINAL_NOT_FOUND'] });
      for (const [quem, { seen, text }] of Object.entries(refused)) {
        expect(seen, quem).toBeUndefined();
        for (const secret of ['closing', 'Cents', String(paidCents), String(returnedCents), 'Mesa']) expect(text, quem).not.toContain(secret);
      }
    } finally {
      await http.close();
    }
  });

  it('duas parciais ao mesmo tempo: a trava por original deixa passar só o que cabe, e a soma continua igual à original', async () => {
    const h = await harness();
    const { document, items, taxes } = await h.invoiced({ items: [{ itemId: h.mesa.id, quantity: '3', unitPriceCents: 33_333 }] });
    const lines = [{ itemId: items[0]!, quantity: '1' }];
    h.at(JANUARY);
    const seen = await h.returns.preview(h.actor(), h.refOf(document.id), { lines });
    const attempts = await Promise.allSettled([1, 2].map(() => h.returns.issue(h.actor(), h.refOf(document.id), { lines, previewHash: seen.previewHash, idempotencyKey: h.key() })));
    const passed = attempts.flatMap((entry) => (entry.status === 'fulfilled' ? [entry.value.document.id] : []));
    expect(passed.length).toBeGreaterThanOrEqual(1);
    const parts = await Promise.all(passed.map(async (id) => reformOf((await h.taxesOf(id))[items[0]!]!)));
    const rest = await h.giveBack(document.id, [{ itemId: items[0]!, quantity: String(3 - passed.length) }]);
    expect(sum([...parts, reformOf(rest.taxes[items[0]!]!)])).toEqual(totals(reformOf(taxes[items[0]!]!)));
  });

  // FIX-R27-JAN: saldo e situação da original com duas conexões.
  it('duas conexões devolvendo 2 de 3 ao mesmo tempo: sai uma, a outra recusa sem falar com o emissor, e o saldo nunca passa do faturado', async () => {
    const h = await harness();
    for (const when of ['2026-12-28T12:00:00.000Z', JANUARY]) {
      h.at('2026-12-20T12:00:00.000Z');
      const { document, items } = await h.invoiced({ items: [{ itemId: h.mesa.id, quantity: '3', unitPriceCents: 33_333 }] });
      const lines = [{ itemId: items[0]!, quantity: '2' }];
      h.at(when);
      const seen = await h.returns.preview(h.actor(), h.refOf(document.id), { lines });
      const sent = h.provider.issued.length;
      const attempts = await Promise.allSettled([1, 2].map(() => h.returns.issue(h.actor(), h.refOf(document.id), { lines, previewHash: seen.previewHash, idempotencyKey: h.key() })));
      expect(attempts.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
      expect(attempts.flatMap((entry) => (entry.status === 'rejected' ? [(entry.reason as { code: string }).code] : []))[0]).toMatch(/^(FISCAL_RETURN_EXCEEDS_ORIGINAL|FISCAL_PREVIEW_STALE)$/u);
      expect(h.provider.issued.length - sent).toBe(1);
      expect((await h.returns.related(h.actor(), document.id)).balance).toEqual([expect.objectContaining({ returned: '2', available: '1' })]);
    }
  });

  it('original cancelada depois de o pedido ser gravado: a emissão recusa', async () => {
    const h = await harness();
    const { document, items } = await h.invoiced({ items: [{ itemId: h.mesa.id, quantity: '3', unitPriceCents: 33_333 }] });
    const issue = h.issuance.issue.bind(h.issuance);
    h.issuance.issue = async (...args) => {
      h.issuance.issue = issue;
      await h.cancel(document.id);
      return issue(...args);
    };
    const sent = h.provider.issued.length;
    await expect(h.giveBack(document.id, [{ itemId: items[0]!, quantity: '1' }])).rejects.toMatchObject({ code: 'FISCAL_RETURN_NOT_AUTHORIZED' });
    expect(h.provider.issued).toHaveLength(sent);
  });

  it('enquanto a devolução é reservada, o cancelamento da original espera; outra empresa não a enxerga', async () => {
    const h = await harness();
    const { document } = await h.invoiced({ items: [{ itemId: h.mesa.id, quantity: '3', unitPriceCents: 33_333 }] });
    const original = { documentId: document.id, receivedId: null };
    const { requests } = h.returnsBackend;
    let cancelled = false;
    const cancelling = await h.returnsBackend.transaction(scope, async (tx) => {
      expect(await requests.originalStatus(tx, scope, original)).toBe('autorizada');
      const pending = h.cancel(document.id).then(() => { cancelled = true; });
      await new Promise((resolve) => { setTimeout(resolve, 400); });
      expect(cancelled).toBe(false);
      return { pending };
    });
    await cancelling.pending;
    expect(await h.returnsBackend.transaction(scope, (tx) => requests.originalStatus(tx, scope, original))).toBe('cancelada');
    expect(await h.returnsBackend.transaction(stranger, (tx) => requests.originalStatus(tx, stranger, original))).toBeNull();
    // Nota recebida: o papel do aplicativo pode prender a linha (sem erro de permissão).
    expect(await h.returnsBackend.transaction(scope, (tx) => requests.originalStatus(tx, scope, { documentId: null, receivedId: randomUUID() }))).toBeNull();
  });
});
