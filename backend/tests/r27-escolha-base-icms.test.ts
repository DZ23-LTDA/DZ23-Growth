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
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner, ...(ACCESS_TEST_MEMBERS[member].preset === 'contador' ? { isAccountant: true as const } : {}),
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

  describe('exceção à orientação do estado, sem lei nem decreto', () => {
    const orientacao = (uf: string, validFrom = '2027-01-01', validTo: string | null = '2033-01-01'): TaxRule => {
      const rule = act(uf, validFrom, validTo);
      return { ...rule, id: `${rule.id}.orientacao`, scenarios: [...rule.scenarios, 'fonte:orientacao-do-estado'] };
    };
    const JUDICIAL = { kind: 'decisao_judicial', confirmedBy: 'Contadora SINTETICA, CRC 0000', lastDay: null };
    const montar = async (uf = 'BA') => {
      const fixture = await buildFixture();
      fixture.backend.rows.push({ owner: null, rule: orientacao(uf) });
      const at = (day: string, knownAt?: string) => fixture.answerAt(day, knownAt, uf);
      const pedir = (over: Record<string, unknown> = {}, actor?: AccessTestMember) => fixture.choose({ uf, validFrom: '2027-01-01', exception: JUDICIAL, ...over }, actor);
      return { ...fixture, at, pedir };
    };

    it.each(['BA', 'GO'])('em %s: a orientação responde sozinha; a exceção responde na vigência dela, com motivo, quem confirmou, aviso e trilha', async (uf) => {
      const { at, pedir, send, events, clock } = await montar(uf);
      expect(at('2027-06-01')).toBe(true);
      const saved = await pedir({ exception: { ...JUDICIAL, lastDay: '2027-12-31' } });
      expect(saved.statusCode, saved.body).toBe(201);
      expect(data(saved).choices).toMatchObject([{ answer: 'fora', validFrom: '2027-01-01', validTo: '2028-01-01', notes: REASON, exception: { kind: 'decisao_judicial', confirmedBy: 'Contadora SINTETICA, CRC 0000' },
        accountantConfirmed: false, source: { validatedBy: 'dono-1' } }]);
      expect(data(saved).choices[0].explanation).toMatch(new RegExp(`contraria a orientação da Receita do ${uf}.*multa e juros`, 'u'));
      expect(events).toMatchObject([{ action: 'fiscal_rule.version.create', summary: expect.stringMatching(/^Exceção à orientação do estado/u) as string,
        after: { reason: REASON, exception: { kind: 'decisao_judicial', confirmedBy: 'Contadora SINTETICA, CRC 0000' }, validTo: '2028-01-01' } }]);
      const before = clock.at;
      clock.at = '2026-12-26T15:00:01.000Z';
      expect([at('2027-01-01'), at('2027-12-31'), at('2028-01-01')]).toEqual([false, false, true]);
      expect(at('2027-06-01', '2026-12-26T14:59:59.000Z'), `o que se sabia antes de ${before} não muda`).toBe(true);
      expect(data(await send('contador-1', 'GET', URL_CHOICE))).toMatchObject({ mayMakeException: true });
      expect(data(await send('admin-1', 'GET', URL_CHOICE))).toMatchObject({ mayMakeException: false });
    });

    it('sem motivo, sem tipo ou sem quem confirmou, nada é gravado; a resposta contrária sem exceção explica o que falta', async () => {
      const { pedir, current } = await montar();
      const plain = await pedir({ exception: undefined });
      expect(plain.statusCode, plain.body).toBe(422);
      expect(message(plain)).toMatch(/BA já respondeu.*registre uma exceção: diga o motivo e quem confirmou/u);
      for (const over of [{ reason: '  ' }, { exception: { ...JUDICIAL, kind: 'porque_sim' } }, { exception: { ...JUDICIAL, confirmedBy: ' ' } }, { exception: { kind: 'decisao_judicial' } }]) {
        expect((await pedir(over)).statusCode, JSON.stringify(over)).toBe(400);
      }
      const same = await pedir({ answer: 'dentro' });
      expect(message(same)).toMatch(/já é a resposta do estado/u);
      expect(message(await pedir({ exception: { ...JUDICIAL, lastDay: '2026-12-31' } }))).toMatch(/último dia da exceção vem antes do primeiro/u);
      expect(current()).toEqual([]);
    });

    it('só o dono e o contador: administrador que edita o fiscal não registra nem encerra', async () => {
      const { pedir, current, seen, choose } = await montar();
      const refused = await pedir({}, 'admin-1');
      expect(refused.statusCode, refused.body).toBe(403);
      expect(message(refused)).toMatch(/Só o dono da empresa ou o contador/u);
      expect(current()).toEqual([]);
      expect((await choose({}, 'admin-1')).statusCode, 'estado sem resposta continua como era').toBe(201);
      expect((await pedir({ exception: { ...JUDICIAL, kind: 'orientacao_do_contador' } }, 'contador-1')).statusCode).toBe(201);
      const baOnly = seen().filter((key) => current().some((rule) => rule.match.ufOrigin === 'BA' && key.startsWith(rule.id)));
      expect((await pedir({ answer: 'dentro', exception: undefined, seen: baOnly }, 'admin-1')).statusCode).toBe(403);
      expect(current().filter((rule) => rule.match.ufOrigin === 'BA')).toMatchObject([{ validTo: '2033-01-01', version: 1 }]);
    });

    it('lei ou decreto não tem exceção, nem antes, nem depois da orientação', async () => {
      const { pedir, choose, backend, at, clock } = await montar();
      const law = await choose({ uf: 'PR', validFrom: '2027-01-01', exception: JUDICIAL });
      expect(law.statusCode, law.body).toBe(422);
      expect(message(law)).toMatch(/lei e decreto não têm exceção/u);
      expect(message(await choose({ uf: 'SP', exception: JUDICIAL }))).toMatch(/exceção só existe onde o estado publicou orientação/u);
      // Lei que começa no meio da orientação: a exceção para na véspera; lei publicada depois vence a exceção.
      backend.rows.push({ owner: null, rule: act('BA', '2029-01-01') });
      expect(data(await pedir()).choices).toMatchObject([{ validFrom: '2027-01-01', validTo: '2029-01-01' }]);
      backend.rows.push({ owner: null, rule: { ...act('BA', '2028-01-01', '2029-01-01'), id: 'uf.ba.lei-SINTETICA' } });
      clock.at = '2026-12-26T15:00:01.000Z';
      expect([at('2027-12-31'), at('2028-01-01')]).toEqual([false, true]);
    });

    it('voltar a seguir o estado encerra a exceção no dia pedido, guarda o que passou e o motivo; a que não começou é desfeita e pode ser refeita', async () => {
      const { pedir, seen, current, at, clock, events, send } = await montar();
      await pedir();
      clock.at = '2027-03-10T15:00:00.000Z';
      const ended = await pedir({ answer: 'dentro', validFrom: '2027-04-01', exception: undefined, reason: 'A liminar SINTETICA caiu.', seen: seen() });
      expect(ended.statusCode, ended.body).toBe(201);
      expect(current()).toMatchObject([{ validFrom: '2027-01-01', validTo: '2027-04-01', notes: REASON }]);
      expect(events.at(-1)).toMatchObject({ summary: expect.stringMatching(/encerrada/u) as string, after: { changeReason: 'A liminar SINTETICA caiu.' } });
      expect((await pedir({ validFrom: '2027-06-01', seen: seen() })).statusCode).toBe(201);
      expect((await pedir({ answer: 'dentro', validFrom: '2027-05-01', exception: undefined, seen: seen() })).statusCode).toBe(201);
      clock.at = '2027-03-10T15:00:01.000Z';
      expect([at('2027-03-31'), at('2027-04-01'), at('2027-06-01')]).toEqual([false, true, true]);
      const visible = data(await send('dono-1', 'GET', URL_CHOICE)).choices as Array<{ id: string; version: number }>;
      expect(visible).toHaveLength(1);
      const none = await pedir({ answer: 'dentro', validFrom: '2027-05-01', exception: undefined, seen: visible.map((choice) => `${choice.id}@v${choice.version}`) });
      expect(message(none)).toMatch(/não tem exceção de 01\/05\/2027 em diante/u);
      expect((await pedir({ validFrom: '2027-05-01', seen: visible.map((choice) => `${choice.id}@v${choice.version}`) })).statusCode).toBe(201);
      clock.at = '2027-03-10T15:00:02.000Z';
      expect([at('2027-04-30'), at('2027-05-01'), at('2027-06-01'), at('2032-12-31')]).toEqual([true, false, false, false]);
      const windows = current().map((rule) => [rule.validFrom, rule.validTo]);
      expect(windows.slice(1).every(([from], index) => windows[index]![1]! <= from!), JSON.stringify(windows)).toBe(true);
    });

    it('repetir o pedido não grava de novo, e ninguém assume a exceção de outro pela validação de regras', async () => {
      const { pedir, current, send } = await montar();
      await pedir();
      expect((await pedir()).statusCode).toBe(200);
      const [rule] = current();
      const taken = await send('admin-1', 'POST', `/api/fiscal/v2/tax-rules/${rule!.id}/validate`, { expectedVersion: 1 });
      expect(taken.statusCode, taken.body).toBe(422);
      expect(current()).toMatchObject([{ version: 1, source: { validatedBy: 'dono-1' } }]);
    });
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