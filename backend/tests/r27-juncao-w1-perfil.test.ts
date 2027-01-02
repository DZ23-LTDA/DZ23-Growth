import { describe, expect, it, vi, afterEach } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { FiscalProfileService, inMemoryFiscalProfileBackend } from '../api/src/fiscal/profile/index.js';
import { createReleaseGates, profileReleaseStatus } from '../api/src/fiscal/release-gates/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

// A tela é provada com a trava sem linha para operação de 2027; o arquivo entregue está em r27-trava-ambiente.test.ts.
vi.mock('../data/liberacao-fiscal/reforma-2027.json', async (original) => (await import('./helpers/r27-nota-tardia.js')).comNotaTardia(await original(), []));

/*
 * JUNCAO-R27-W1 (junções da A5): o servidor confere a opção "por fora" (quem pode e desde quando), recusa quem gravou sobre uma versão que
 * não viu, mantém a opção quando o regime muda sem falar dela, e diz à tela o estado da trava. Dados SINTETICOS, sem banco.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const EST = '11111111-1111-4111-8111-111111111111';
const REGIME = `/api/fiscal/profile/${EST}/regime`;
const RELEASE = `/api/fiscal/profile/${EST}/release`;

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

async function fixture(start = '2026-12-22T15:00:00.000Z') {
  let now = Date.parse(start);
  const clock = { now: () => new Date(now += 1000) };
  const backend = inMemoryFiscalProfileBackend({ clock });
  backend.memory.addEstablishment(SCOPE, EST);
  const audit: AuditSink = { record: async () => undefined };
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalProfile: { backend, audit, clock } } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) => sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  let seq = 0;
  const change = (body: Record<string, unknown>, idempotencyKey = `chave-juncao-w1-${++seq}-sintetica`) => send('contador-1', 'POST', REGIME, { idempotencyKey, reason: 'SINTETICO', ...body });
  return { send, change };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
type Version = { id: string; regime: string; ibsCbsRegime: string; validFrom: string; validTo: string | null };
const versions = async (send: Awaited<ReturnType<typeof fixture>>['send']): Promise<Version[]> =>
  (data(await send('contador-1', 'GET', REGIME)).versions as Version[]).sort((a, b) => a.validFrom.localeCompare(b.validFrom));

describe('A5, junção 1: quem pode optar por fora e desde quando', () => {
  it('Simples Nacional e excesso de sublimite, em 1º de janeiro ou 1º de julho de 2027 em diante: grava', async () => {
    for (const [regime, validFrom] of [['simples_nacional', '2027-01-01'], ['simples_nacional', '2027-07-01'], ['simples_excesso_sublimite', '2028-01-01']] as const) {
      const { change } = await fixture();
      const saved = await change({ regime, validFrom, ibsCbsRegime: 'simples_hibrido' });
      expect(saved.statusCode, saved.body).toBe(201);
      expect(data(saved).profile).toMatchObject({ regime, validFrom, ibsCbsRegime: 'simples_hibrido' });
    }
  });

  it.each([
    ['MEI', { regime: 'mei', validFrom: '2027-01-01' }, /MEI/u],
    ['antes de 2027', { regime: 'simples_nacional', validFrom: '2026-07-01' }, /01\/01\/2027/u],
    ['no meio do semestre', { regime: 'simples_nacional', validFrom: '2027-03-01' }, /1º de janeiro ou 1º de julho/u],
    ['no dia seguinte ao começo', { regime: 'simples_nacional', validFrom: '2027-07-02' }, /1º de janeiro ou 1º de julho/u],
    ['Lucro Real', { regime: 'lucro_real', validFrom: '2027-01-01' }, /Simples Nacional/u],
  ] as const)('%s: 422 com o motivo, e nada é gravado', async (_name, body, reason) => {
    const { send, change } = await fixture();
    const refused = await change({ ...body, ibsCbsRegime: 'simples_hibrido' });
    expect(refused.statusCode, refused.body).toBe(422);
    expect(errorCode(refused.body)).toBe('FISCAL_PROFILE_INVALID');
    expect(JSON.parse(refused.body).error.message).toMatch(reason);
    expect(await versions(send)).toEqual([]);
  });

  it('voltar para "tudo na guia" não tem trava de data além do que já existia', async () => {
    const { change } = await fixture();
    expect((await change({ regime: 'simples_nacional', validFrom: '2027-01-01', ibsCbsRegime: 'simples_hibrido' })).statusCode).toBe(201);
    expect((await change({ regime: 'simples_nacional', validFrom: '2027-07-01', ibsCbsRegime: 'simples' })).statusCode).toBe(201);
  });
});

describe('A5, junção 2: a versão que a pessoa viu', () => {
  it('versão trocada por outra pessoa: 409 FISCAL_PROFILE_VERSION_CONFLICT, e a dela fica; com a versão atual, grava', async () => {
    const { send, change } = await fixture();
    await change({ regime: 'simples_nacional', validFrom: '2026-01-01' });
    const seen = (await versions(send))[0]!.id;
    expect((await change({ regime: 'simples_nacional', validFrom: '2027-01-01', ibsCbsRegime: 'simples_hibrido', expectedVersionId: seen })).statusCode).toBe(201);

    // A segunda pessoa abriu a tela antes: ainda vê a versão antiga cobrindo 01/01/2027.
    const late = await change({ regime: 'lucro_presumido', validFrom: '2027-01-01', expectedVersionId: seen });
    expect(late.statusCode, late.body).toBe(409);
    expect(errorCode(late.body)).toBe('FISCAL_PROFILE_VERSION_CONFLICT');
    const after = await versions(send);
    expect(after.map((version) => [version.validFrom, version.regime, version.ibsCbsRegime])).toEqual([
      ['2026-01-01', 'simples_nacional', 'simples'], ['2027-01-01', 'simples_nacional', 'simples_hibrido'],
    ]);
    expect((await change({ regime: 'lucro_presumido', validFrom: '2027-01-01', expectedVersionId: after[1]!.id })).statusCode).toBe(201);
  });

  it('`null` = "não vi versão nesta data": grava se não há, 409 se alguém gravou; e a repetição da mesma chave não vira conflito', async () => {
    const { change } = await fixture();
    const body = { regime: 'simples_nacional', validFrom: '2026-01-01', expectedVersionId: null };
    const repeated = 'chave-juncao-w1-repetida-sintetica';
    expect((await change(body, repeated)).statusCode).toBe(201);
    expect((await change(body, repeated)).statusCode).toBe(200);
    expect(errorCode((await change({ ...body, regime: 'lucro_real' })).body)).toBe('FISCAL_PROFILE_VERSION_CONFLICT');
  });

  it('id fora do formato: 400', async () => {
    const { change } = await fixture();
    expect((await change({ regime: 'mei', validFrom: '2026-01-01', expectedVersionId: 'x' })).statusCode).toBe(400);
  });
});

describe('A5, junção 3: mudar o regime sem falar da opção não a apaga', () => {
  it('dentro do Simples a opção da data fica, mesmo no meio do semestre; antes dela, nada muda', async () => {
    const { send, change } = await fixture();
    await change({ regime: 'simples_nacional', validFrom: '2026-01-01' });
    await change({ regime: 'simples_nacional', validFrom: '2027-01-01', ibsCbsRegime: 'simples_hibrido' });
    const moved = await change({ regime: 'simples_excesso_sublimite', validFrom: '2027-03-15' });
    expect(moved.statusCode, moved.body).toBe(201);
    expect((await versions(send)).map((version) => [version.validFrom, version.regime, version.ibsCbsRegime])).toEqual([
      ['2026-01-01', 'simples_nacional', 'simples'],
      ['2027-01-01', 'simples_nacional', 'simples_hibrido'],
      ['2027-03-15', 'simples_excesso_sublimite', 'simples_hibrido'],
    ]);
  });

  it('virar MEI ou Lucro usa o padrão do regime novo; e a opção escrita no pedido sempre vence', async () => {
    for (const [body, option] of [
      [{ regime: 'mei' }, 'simples'], [{ regime: 'lucro_presumido' }, 'regular'], [{ regime: 'simples_excesso_sublimite', ibsCbsRegime: 'simples' }, 'simples'],
    ] as const) {
      const { change } = await fixture();
      await change({ regime: 'simples_nacional', validFrom: '2027-01-01', ibsCbsRegime: 'simples_hibrido' });
      const saved = await change({ validFrom: '2027-07-01', ...body });
      expect(saved.statusCode, saved.body).toBe(201);
      expect(data(saved).profile.ibsCbsRegime).toBe(option);
    }
  });
});

describe('A5, junção 4: a tela lê o estado da trava', () => {
  it('fato de 2027: travada em todo modelo, com o código, o motivo e o que fazer; 31/12/2026: liberada', async () => {
    const { send, change } = await fixture();
    await change({ regime: 'simples_nacional', validFrom: '2026-01-01' });
    const closed = await send('financeiro-1', 'GET', `${RELEASE}?on=2027-01-01`);
    expect(closed.statusCode, closed.body).toBe(200);
    const { release } = data(closed);
    expect(release).toMatchObject({ on: '2027-01-01', startsOn: '2027-01-01', taxpayer: 'simples_guia_unica', state: 'travada' });
    expect(release.models).toHaveLength(11);
    for (const item of release.models) {
      expect(item).toMatchObject({ open: false, gateId: expect.stringContaining(`r27:simples_guia_unica:${item.model}:`), message: expect.stringContaining('não vai sair pelo DZ23'), nextStep: expect.any(String) });
    }
    expect(release.message).toContain('antes de usar um número da sua série');
    expect(release.nextStep).toContain('Emita a nota por outro sistema autorizado e avise o seu contador. Notas com data até 31/12/2026 continuam saindo');

    const open = data(await send('financeiro-1', 'GET', `${RELEASE}?on=2026-12-31`)).release;
    expect(open).toMatchObject({ state: 'liberada', message: null, nextStep: null });
    expect(open.models.every((item: { open: boolean; gateId: null }) => item.open && item.gateId === null)).toBe(true);
  });

  it('R-27-25: em janeiro, a operação de dezembro que ficou sem nota também aparece travada, com o que fazer', async () => {
    const { send, change } = await fixture('2027-01-04T15:00:00.000Z');
    await change({ regime: 'simples_nacional', validFrom: '2026-01-01' });
    const { release } = data(await send('financeiro-1', 'GET', `${RELEASE}?on=2026-12-31`));
    expect(release).toMatchObject({ on: '2026-12-31', state: 'travada' });
    expect(release.models.every((item: { open: boolean; gateId: string }) => !item.open && item.gateId.endsWith(':emitida_depois_da_virada'))).toBe(true);
    expect(release.message).toContain('Para operações anteriores a 01/01/2027 que ainda não têm nota');
    expect(release.nextStep).toContain('Operações até 31/12/2026 que ficaram sem nota também estão travadas: fale com o contador');
    expect(release.nextStep).not.toContain('continuam saindo');
  });

  it('a pergunta "e se eu optar por fora?" vem antes de gravar, e não grava nada', async () => {
    const { send, change } = await fixture();
    await change({ regime: 'simples_nacional', validFrom: '2026-01-01' });
    const answer = data(await send('contador-1', 'GET', `${RELEASE}?on=2027-01-01&ibsCbsRegime=simples_hibrido`)).release;
    expect(answer).toMatchObject({ taxpayer: 'simples_por_fora', state: 'travada' });
    expect(answer.message).toContain('paga CBS e IBS por fora da guia');
    expect(await versions(send)).toHaveLength(1);
  });

  it('sem regime na data: diz o que falta; sem acesso: 403; data ou opção torta: 400', async () => {
    const { send } = await fixture();
    expect(data(await send('contador-1', 'GET', `${RELEASE}?on=2027-01-01`))).toMatchObject({ release: null, missing: { code: 'FISCAL_PROFILE_MISSING' } });
    expect((await send('vendedor-1', 'GET', `${RELEASE}?on=2027-01-01`)).statusCode).toBe(403);
    for (const query of ['', '?on=2027-13-01', '?on=2027-01-01&ibsCbsRegime=inventado', '?on=2027-01-01&abrir=1']) {
      expect((await send('contador-1', 'GET', `${RELEASE}${query}`)).statusCode, query).toBe(400);
    }
  });

  it('com uma linha liberada (arquivo em memória), só aquele modelo aparece aberto', () => {
    const file = {
      formato: 'dz23-liberacao-fiscal/1', vigoraDesde: '2027-01-01', modelos: ['nfe', 'nfce'],
      liberacoes: [{ contribuinte: 'mei', modelo: 'nfe', modoPreco: null, finalidades: ['normal'], emissores: ['open_notas_br'], evidencia: 'SINTETICO', liberadoEm: '2026-12-22' }],
    };
    const status = profileReleaseStatus(createReleaseGates(file), 'mei', '2027-01-04', '2027-01-04');
    expect(status.state).toBe('parcial');
    expect(status.models.filter((item) => item.open).map((item) => item.model)).toEqual(['nfe']);
    expect(status.message).toContain('NFC-e');
    expect(status.message).not.toMatch(/\bNF-e\b/u);
  });

  it('a nota de venda de 2026 só aparece como disponível no ambiente em que a linha dela abre', () => {
    const late = (modelo: string) => ({ operacao: 'nota_tardia', contribuinte: 'mei', modelo, emissores: ['open_notas_br'], evidencia: 'SINTETICO', liberadoEm: '2027-01-02', validaAte: '2027-02-28' });
    const gates = createReleaseGates({ formato: 'dz23-liberacao-fiscal/1', vigoraDesde: '2027-01-01', modelos: ['nfe', 'nfce', 'nfse'], liberacoes: [], liberacoesOperacaoAnterior: [late('nfe'), late('nfce')] });
    const nextStep = (today: string, environment: 'homologacao' | 'producao') => profileReleaseStatus(gates, 'mei', today, today, environment).nextStep;
    expect(nextStep('2027-01-04', 'homologacao')).toContain('Operações gravadas no DZ23 até 31/12/2026 que ficaram sem nota saem por aqui em NF-e, NFC-e.');
    expect(nextStep('2027-01-04', 'producao')).toContain('ficaram sem nota também estão travadas: fale com o contador');
    expect(nextStep('2027-03-01', 'homologacao')).toContain('também estão travadas');
  });
});

describe('o que acabou de ser gravado aparece na leitura seguinte', () => {
  it('banco com o relógio adiantado em relação à API: regime e regra de operação não somem da tela', async () => {
    const at = Date.parse('2026-12-22T15:00:00.000Z');
    const clock = { now: () => new Date(at) };
    const backend = inMemoryFiscalProfileBackend({ clock: { now: () => new Date(at + 400) } });
    backend.memory.addEstablishment(SCOPE, EST);
    const service = new FiscalProfileService({ backend, clock });
    const actor = { scope: SCOPE, actorId: 'contador-1', audit: async () => undefined };
    await service.changeRegime(actor, EST, { regime: 'simples_nacional', validFrom: '2026-01-01', reason: 'SINTETICO' }, 'chave-relogio-adiantado-sintetica');
    expect((await service.timeline(SCOPE, EST)).map((version) => version.regime)).toEqual(['simples_nacional']);
    expect(await service.findAt(SCOPE, EST, '2026-12-22')).toMatchObject({ regime: 'simples_nacional' });
    const { created } = await service.installDefaultOperationRules(actor);
    expect(created).toBeGreaterThan(0);
    expect(await service.listOperationRules(SCOPE, '2026-12-22')).toHaveLength(created);
    // Com o instante informado, a leitura continua sendo a daquele instante.
    expect(await service.timeline(SCOPE, EST, clock.now())).toEqual([]);
  });
});
