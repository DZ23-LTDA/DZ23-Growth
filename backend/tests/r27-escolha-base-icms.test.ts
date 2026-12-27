import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { icmsBaseExample } from '../api/src/fiscal/price-composition/icms-base-example.js';
import { onTopInIcmsBase } from '../api/src/fiscal/tax-engine/icms-base.js';
import { inMemoryCompanyTaxRulesBackend, selectTaxRule } from '../api/src/fiscal/tax-rules/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { TaxRule } from '../api/src/fiscal/tax-rules/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * PEND-257: a empresa escolhe, por estado, se a CBS e o IBS entram na base do ICMS. A escolha vale do registro em diante, fica com
 * quem decidiu e o motivo, e o ato do estado sempre vence. Dados e atos SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const ESTABLISHMENT = '0c5a0000-0000-4000-8000-0000000000e1';
const URL_CHOICE = '/api/fiscal/v2/tax-rules/icms-base';
const REASON = 'Orientação SINTETICA do contador para o estado.';

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

function act(uf: string, validFrom: string, validTo: string | null = null): TaxRule {
  return {
    id: `uf.${uf.toLowerCase()}.icms.base.SINTETICO`, version: 1, taxKind: 'icms', scope: { kind: 'uf', uf }, match: { operationId: 'base-do-icms:cbs-ibs' }, ratePpm: null,
    baseReductionPpm: 0, mvaPpm: null, cst: null, csosn: null, cstIbsCbs: null, validFrom, validTo, recordedAt: '2026-12-01T10:00:00.000000Z', supersededAt: null,
    scenarios: ['efeito:cbs-ibs-na-base-do-icms'], notes: null,
    source: { act: `Boletim SINTETICO de ${uf}`, url: 'https://uf.exemplo/ato', article: null, publishedOn: '2026-12-01', capturedOn: '2026-12-01', documentSha256: 'a'.repeat(64),
      status: 'oficial', validatedBy: null },
  };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(options: { auditFails?: boolean } = {}) {
  const clock = { at: '2026-12-26T15:00:00.000Z' };
  const backend = inMemoryCompanyTaxRulesBackend({ now: () => new Date(clock.at) });
  backend.rows.push({ owner: null, rule: act('PR', '2027-01-01') });
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { if (options.auditFails) throw new Error('trilha SINTETICA fora do ar'); events.push(event); } };
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalRules: { backend, audit } } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  const choose = (over: Record<string, unknown> = {}, actor: AccessTestMember = 'dono-1') =>
    send(actor, 'POST', URL_CHOICE, { uf: 'SP', answer: 'fora', validFrom: '2026-12-26', reason: REASON, accountantConfirmed: false, seen: [], ...over });
  const current = () => backend.rows.filter((row) => row.owner !== null && row.rule.supersededAt === null).map((row) => row.rule).sort((a, b) => a.validFrom.localeCompare(b.validFrom));
  const seen = () => current().map((rule) => `${rule.id}@v${rule.version}`);
  /** `true` = entra, `false` = não entra, `null` = sem resposta. */
  const answerAt = (factDate: string, knownAt = clock.at, uf = 'SP') => {
    const found = selectTaxRule(backend.rows.map((row) => row.rule), { ...SCOPE, establishmentId: ESTABLISHMENT },
      { taxKind: 'icms', factDate, knownAt: new Date(knownAt), match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: uf }, jurisdiction: { uf } });
    return found.ok ? found.rule.scenarios.includes('efeito:cbs-ibs-na-base-do-icms') : null;
  };
  return { backend, clock, events, send, choose, current, seen, answerAt };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const message = (response: { body: string }) => String(JSON.parse(response.body).error.message);

describe('PEND-257: escolha da empresa, por estado, sobre a CBS e o IBS na base do ICMS', () => {
  it('grava a escolha com quem decidiu, o motivo e se o contador confirmou; o cálculo passa a responder', async () => {
    const { choose, current, events, answerAt, clock } = await buildFixture();
    expect(answerAt('2027-01-10')).toBeNull();
    const saved = await choose();
    expect(saved.statusCode, saved.body).toBe(201);
    expect(current()).toHaveLength(1);
    expect(current()[0]).toMatchObject({ version: 1, taxKind: 'icms', scope: { kind: 'empresa', companyId: SCOPE.companyId }, match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' },
      ratePpm: null, validFrom: '2026-12-26', validTo: null, notes: REASON, source: { status: 'configurada_empresa', validatedBy: 'dono-1' } });
    expect(current()[0]!.scenarios).toContain('efeito:cbs-ibs-fora-da-base-do-icms');
    expect(data(saved).choices[0]).toMatchObject({ awaitingValidation: false, accountantConfirmed: false });
    expect(data(saved).choices[0].explanation).toMatch(/não entram na base do ICMS em SP.*Ainda não confirmada com o contador/su);
    clock.at = '2026-12-26T15:00:01.000Z';
    expect(answerAt('2027-01-10')).toBe(false);
    expect(events.map((event) => event.action)).toEqual(['fiscal_rule.version.create']);
  });

  it('nunca vale para trás: data passada é recusada e nada é gravado; o dia é o da empresa', async () => {
    const { choose, current, events, clock } = await buildFixture();
    const refused = await choose({ validFrom: '2026-12-25' });
    expect(refused.statusCode, refused.body).toBe(422);
    expect(message(refused)).toMatch(/a partir de hoje \(26\/12\/2026\)/u);
    clock.at = '2026-12-27T01:00:00.000Z'; // 26/12, 22h em São Paulo.
    expect((await choose({ validFrom: '2026-12-26' })).statusCode).toBe(201);
    expect(current()).toHaveLength(1);
    expect(events).toHaveLength(1);
  });

  it('trocar vale só do dia da troca em diante: operação anterior continua com a resposta antiga', async () => {
    const { choose, seen, answerAt, clock, current } = await buildFixture();
    await choose();
    clock.at = '2027-01-20T15:00:00.000Z';
    const changed = await choose({ answer: 'dentro', validFrom: '2027-02-01', seen: seen(), accountantConfirmed: true });
    expect(changed.statusCode, changed.body).toBe(201);
    clock.at = '2027-02-10T15:00:00.000Z';
    expect(answerAt('2027-01-31')).toBe(false);
    expect(answerAt('2027-02-01')).toBe(true);
    expect(answerAt('2027-02-01', '2027-01-15T12:00:00.000Z')).toBe(false); // o que se sabia antes da troca não muda
    expect(current().map((rule) => [rule.validFrom, rule.validTo])).toEqual([['2026-12-26', '2027-02-01'], ['2027-02-01', null]]);
  });

  it('troca marcada para o futuro e nova escolha antes dela: vale a última resposta, sem buraco e sem duas regras no mesmo dia', async () => {
    const { choose, seen, answerAt, clock, current } = await buildFixture();
    await choose();
    await choose({ answer: 'dentro', validFrom: '2027-03-01', seen: seen() });
    expect((await choose({ answer: 'fora', validFrom: '2027-02-01', reason: 'Nova orientação SINTETICA.', seen: seen() })).statusCode).toBe(201);
    clock.at = '2027-04-01T15:00:00.000Z';
    for (const day of ['2026-12-26', '2027-01-31', '2027-02-01', '2027-02-28', '2027-03-01', '2028-01-01']) expect(answerAt(day), day).toBe(false);
    const windows = current().map((rule) => [rule.validFrom, rule.validTo]);
    expect(windows).toEqual([['2026-12-26', '2027-02-01'], ['2027-02-01', '2027-03-01'], ['2027-03-01', null]]);
  });

  it('corrigir no mesmo dia grava versão nova da mesma regra e guarda a anterior', async () => {
    const { choose, seen, current, backend } = await buildFixture();
    await choose();
    expect((await choose({ answer: 'dentro', seen: seen() })).statusCode).toBe(201);
    expect(current()).toHaveLength(1);
    expect(current()[0]).toMatchObject({ version: 2, validFrom: '2026-12-26' });
    expect(backend.rows.filter((row) => row.owner !== null)).toHaveLength(2);
  });

  it('repetir o mesmo pedido não grava de novo; tela desatualizada é avisada', async () => {
    const { choose, backend, events } = await buildFixture();
    await choose();
    const again = await choose();
    expect(again.statusCode, again.body).toBe(200);
    expect(backend.rows.filter((row) => row.owner !== null)).toHaveLength(1);
    const stale = await choose({ answer: 'dentro' });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(errorCode(stale.body)).toBe('TAX_RULE_VERSION_CONFLICT');
    expect(events).toHaveLength(1);
  });

  it('estado que já respondeu por ato: recusa; ato que começa depois: a escolha vale até a véspera', async () => {
    const { choose, backend, current, answerAt } = await buildFixture();
    const refused = await choose({ uf: 'PR', validFrom: '2027-01-01' });
    expect(refused.statusCode, refused.body).toBe(422);
    expect(message(refused)).toMatch(/PR já respondeu por ato oficial/u);
    backend.rows.push({ owner: null, rule: act('MG', '2027-03-01') });
    expect((await choose({ uf: 'MG' })).statusCode).toBe(201);
    expect(current()[0]).toMatchObject({ validFrom: '2026-12-26', validTo: '2027-03-01' });
    expect(answerAt('2027-02-28', '2026-12-26T15:00:00.000Z', 'MG')).toBe(false);
    expect(answerAt('2027-03-01', '2026-12-26T15:00:00.000Z', 'MG')).toBe(true);
  });

  it('um estado não responde por outro', async () => {
    const { choose, answerAt } = await buildFixture();
    await choose();
    await choose({ uf: 'RJ', answer: 'dentro' });
    expect([answerAt('2027-01-10'), answerAt('2027-01-10', undefined, 'RJ'), answerAt('2027-01-10', undefined, 'BA')]).toEqual([false, true, null]);
  });

  it('só o dono e quem cuida do fiscal escolhem; motivo e estado válidos são obrigatórios; sem trilha nada é gravado', async () => {
    const { choose, current, send } = await buildFixture();
    expect((await choose({}, 'financeiro-1')).statusCode).toBe(403);
    expect((await choose({}, 'vendedor-1')).statusCode).toBe(403);
    expect((await send('vendedor-1', 'GET', URL_CHOICE)).statusCode).toBe(403);
    for (const over of [{ reason: '   ' }, { reason: 'curto' }, { uf: 'EX' }, { uf: 'XX' }, { answer: 'talvez' }, { validFrom: '2027-02-30' }, { extra: 1 }]) {
      expect((await choose(over)).statusCode, JSON.stringify(over)).toBe(400);
    }
    expect(current()).toEqual([]);
    expect((await choose({}, 'contador-1')).statusCode).toBe(201);
    const down = await buildFixture({ auditFails: true });
    expect((await down.choose()).statusCode).toBe(503);
  });

  it('a leitura traz o dia da empresa, os atos dos estados e as escolhas em vigor', async () => {
    const { choose, send } = await buildFixture();
    await choose({ accountantConfirmed: true });
    const response = await send('financeiro-1', 'GET', URL_CHOICE);
    expect(response.statusCode, response.body).toBe(200);
    expect(data(response)).toMatchObject({ today: '2026-12-26', acts: [{ uf: 'PR', answer: 'dentro', act: 'Boletim SINTETICO de PR', guidance: false, validFrom: '2027-01-01', validTo: null }],
      choices: [{ match: { ufOrigin: 'SP' }, accountantConfirmed: true }] });
  });

  it('exemplo de R$ 1.000,00 com ICMS de 18%, CBS de 8,8% e IBS de 0,1%: dentro, o ICMS é sobre tudo; fora, sobre o valor sem os dois', () => {
    // Fora: 1000 / (1 + 0,089 × 0,82) = 931,98; ICMS 167,76; CBS e IBS 68,02; sobra 764,22. Dentro: ICMS 180,00; CBS e IBS 67,02; sobra 752,98.
    const example = icmsBaseExample({ cbs: 88_000, ibs_uf: 500, ibs_mun: 500 });
    expect(example).toMatchObject({ priceCents: 100_000, icmsPercent: 18 });
    for (const side of [example.dentro, example.fora]) expect(side.icmsCents + side.cbsIbsCents + side.keepsCents).toBe(100_000);
    expect(example.dentro.icmsCents).toBe(18_000);
    expect(Math.abs(example.dentro.cbsIbsCents - 6_702)).toBeLessThanOrEqual(1);
    expect(example.fora.icmsCents).toBe(16_776);
    expect(Math.abs(example.fora.cbsIbsCents - 6_802)).toBeLessThanOrEqual(1);
  });

  it('sem escolha, a recusa do cálculo ensina onde escolher e com quem confirmar', async () => {
    const gaps: string[] = [];
    const log = { use: () => undefined, gap: (_code: string, _item: string, _kind: string, detail: string) => { gaps.push(detail); return null; } };
    const line = (taxKind: string) => ({ taxKind, informative: false, ratePpm: 100_000, amountCents: 100 });
    const answer = await onTopInIcmsBase(async (query) => ({ ok: false, code: 'TAX_RULE_NOT_FOUND', taxKind: query.taxKind, missing: '' }),
      { itemId: 'item-1', factDate: '2027-01-10', knownAt: new Date('2027-01-10T12:00:00Z'), ufOrigin: 'SP', ufDestination: 'SP', lines: [line('icms'), line('cbs')] as never }, log as never);
    expect(answer).toBeNull();
    expect(gaps[0]).toMatch(/Nada foi calculado.*Configurações fiscais.*CBS e IBS na base do ICMS.*SP.*contador/su);
  });
});