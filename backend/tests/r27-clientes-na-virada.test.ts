import { createServer } from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { BUYERS_LOOKUP_JOB, createBuyersLookupJob, watchLookup } from '../api/src/fiscal/alerts/buyers-to-identify.job.js';
import { inMemoryBuyersToIdentify, readBuyersToIdentify } from '../api/src/fiscal/alerts/buyers-to-identify.js';
import { cnpjNatureLookup } from '../api/src/fiscal/origins/buyer-nature.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { REFORM_CHARGE_SINCE } from '../api/src/fiscal/tax-rules/index.js';
import { CnpjLookupError } from '../api/src/public-lookups/cnpj.lookup.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { BuyersToIdentifyView, OpenBuyer, WaitingCharge } from '../api/src/fiscal/alerts/buyers-to-identify.js';
import type { AddressInfo } from 'node:net';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * R27 (REV-B6, achado 5): clientes com CNPJ que ninguém disse se são particulares ou órgão público, e que têm contrato, orçamento ou ordem de
 * serviço em aberto. A lista avisa em dezembro; a consulta do CNPJ responde sozinha o que der. No Postgres: r27-clientes-na-virada.integration.
 * Dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OUTRA = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };
const URL_PATH = '/api/fiscal/v2/alerts/buyers-to-identify';
const id = (n: number) => `00000000-0000-4000-8000-0000000009${String(n).padStart(2, '0')}`;
const cliente = (n: number, extra: Partial<OpenBuyer> = {}): OpenBuyer => ({ partyId: id(n), name: `Hospital ${n} SINTETICO`, buyerType: null, hasCnpj: true, contracts: 0, quotes: 1, serviceOrders: 0, ...extra });

const CLIENTES = [
  cliente(1, { contracts: 2, quotes: 0 }), cliente(2), cliente(3, { quotes: 0, serviceOrders: 1 }),
  cliente(4, { name: 'Mercearia SINTETICO Ltda' }),
  cliente(5, { name: 'Escola SINTETICO', buyerType: 'municipio', contracts: 1 }),
];
const fonte = (rows = CLIENTES, extra: { timeZone?: string; taxed?: boolean } = {}) => inMemoryBuyersToIdentify([{ scope: SCOPE, rows }, { scope: OUTRA, rows: [cliente(9)] }], extra);
const ler = (instante: string, source = fonte(), page = { limit: 50, offset: 0 }) => readBuyersToIdentify({ source, gates: productionReleaseGates, clock: { now: () => new Date(instante) } }, SCOPE, page);

describe('clientes a identificar antes da virada', () => {
  it('em dezembro avisa quem falta responder e quem é órgão público, com o que cada um tem em aberto; a firma "Ltda" não entra', async () => {
    expect(await ler('2026-12-05T15:00:00.000Z')).toEqual({
      startsOn: '2027-01-01', today: '2026-12-05', started: false, notify: true, restricted: false, unanswered: 3, publicBodies: 1, total: 4, limit: 50, offset: 0,
      items: [
        { partyId: id(1), name: 'Hospital 1 SINTETICO', situation: 'sem_resposta', contracts: 2, quotes: 0, serviceOrders: 0, waitingCharges: [] },
        { partyId: id(2), name: 'Hospital 2 SINTETICO', situation: 'sem_resposta', contracts: 0, quotes: 1, serviceOrders: 0, waitingCharges: [] },
        { partyId: id(3), name: 'Hospital 3 SINTETICO', situation: 'sem_resposta', contracts: 0, quotes: 0, serviceOrders: 1, waitingCharges: [] },
        { partyId: id(5), name: 'Escola SINTETICO', situation: 'orgao_publico', contracts: 1, quotes: 1, serviceOrders: 0, waitingCharges: [] },
      ],
    });
  });

  it('R-R27-B6-06: diz com que vencimento a cobrança parada sai se a pessoa responder hoje: o original, hoje mais o prazo do contrato, ou o escolhido', async () => {
    const parada = (extra: Partial<WaitingCharge>): WaitingCharge => ({ contractId: id(50), contractNumber: 7, competence: '2027-01', dueDate: '2027-01-10', termDays: 5, chosen: null, ...extra });
    const vencimento = async (dia: string, extra: Partial<WaitingCharge> = {}) => (await ler(`${dia}T15:00:00.000Z`, fonte([cliente(1, { contracts: 1, waiting: [parada(extra)] })]))).items[0]!.waitingCharges;
    expect(await vencimento('2027-01-05')).toEqual([{ contractId: id(50), contractNumber: 7, competence: '2027-01', originalDueDate: '2027-01-10', dueDate: '2027-01-10' }]);
    expect(await vencimento('2027-01-06')).toMatchObject([{ dueDate: '2027-01-11' }]);
    expect(await vencimento('2027-02-19', { termDays: 0 })).toMatchObject([{ originalDueDate: '2027-01-10', dueDate: '2027-02-19' }]);
    expect(await vencimento('2027-02-19', { chosen: '2027-03-01' })).toMatchObject([{ dueDate: '2027-03-01' }]);
    // Data escolhida que já passou: volta a valer o prazo do contrato.
    expect(await vencimento('2027-03-02', { chosen: '2027-03-01' })).toMatchObject([{ dueDate: '2027-03-07' }]);
  });

  it('antes de dezembro responde sem avisar; depois da virada continua avisando; o dia é o da empresa', async () => {
    expect(await ler('2026-12-01T02:59:59.000Z')).toMatchObject({ today: '2026-11-30', notify: false, total: 4 });
    expect(await ler('2027-01-10T15:00:00.000Z')).toMatchObject({ started: true, notify: true });
    expect(await ler('2027-01-01T03:30:00.000Z', fonte(CLIENTES, { timeZone: 'America/Manaus' }))).toMatchObject({ today: '2026-12-31', started: false });
  });

  it('empresa que não cobra CBS e IBS (guia única, MEI) ou sem configuração fiscal: nada a perguntar', async () => {
    expect(await ler('2026-12-05T15:00:00.000Z', fonte(CLIENTES, { taxed: false }))).toMatchObject({ notify: false, unanswered: 0, publicBodies: 0, total: 0, items: [] });
  });

  it('todo mundo respondido: não avisa; a página corta a lista, não os totais', async () => {
    expect(await ler('2026-12-05T15:00:00.000Z', fonte([cliente(4, { name: 'Mercearia SINTETICO Ltda' })]))).toMatchObject({ notify: false, total: 0 });
    expect(await ler('2026-12-05T15:00:00.000Z', fonte(), { limit: 1, offset: 1 })).toMatchObject({ total: 4, unanswered: 3, items: [{ partyId: id(2) }] });
  });
});

describe('consulta dos CNPJ em lote', () => {
  const rodar = async (instante: string, rows: OpenBuyer[], options: { taxed?: boolean; down?: () => boolean; max?: number } = {}) => {
    const consultados: string[] = [];
    const job = createBuyersLookupJob(() => ({ source: fonte(rows, { taxed: options.taxed ?? true }), gates: productionReleaseGates,
      learn: async (_scope, partyId) => { consultados.push(partyId); return partyId === id(2) ? 'particular' : null; }, isDown: options.down ?? (() => false) }), options.max ?? 200);
    expect(job).toMatchObject({ name: BUYERS_LOOKUP_JOB, oncePerBusinessDay: true });
    const today = instante.slice(0, 10);
    const report = await job.run({ now: new Date(instante), scope: SCOPE, today, checkpoint: async () => undefined } as unknown as FinanceJobContext);
    return { consultados: consultados.sort(), report };
  };

  it('pergunta à base só por quem tem CNPJ, ninguém respondeu e a firma não decide; conta os que resolveu', async () => {
    expect(await rodar('2026-12-05T15:00:00.000Z', [...CLIENTES, cliente(6, { hasCnpj: false })])).toEqual({ consultados: [id(1), id(2), id(3)], report: { processed: 1, failed: 0 } });
  });

  it('antes de dezembro e em empresa fora da regra não consulta ninguém', async () => {
    expect((await rodar('2026-11-30T15:00:00.000Z', CLIENTES)).consultados).toEqual([]);
    expect((await rodar('2026-12-05T15:00:00.000Z', CLIENTES, { taxed: false })).consultados).toEqual([]);
  });

  it('base fora do ar: para e avisa a falha; amanhã tenta de novo', async () => {
    let feitas = 0;
    expect(await rodar('2026-12-05T15:00:00.000Z', CLIENTES, { down: () => { feitas += 1; return feitas > 1; } })).toMatchObject({ report: { processed: 1, failed: 1 } });
  });

  it('três falhas seguidas são base fora do ar; CNPJ que ela não conhece ou uma resposta no meio zeram a conta', async () => {
    const respostas: Array<string | Error> = [];
    const { lookup, isDown } = watchLookup(async () => { const resposta = respostas.shift()!; if (resposta instanceof Error) throw resposta; return { legalNature: resposta, address: { state: 'SP' } }; });
    const consultar = async (...lista: Array<string | Error>) => { respostas.push(...lista); for (const _ of lista) await lookup!('11222333000181').catch(() => undefined); return isDown(); };
    const fora = new CnpjLookupError('CNPJ_PROVIDER_UNAVAILABLE', 'fora', 502);
    const desconhecido = new CnpjLookupError('CNPJ_NOT_FOUND', 'não achei', 404);
    expect(await consultar(desconhecido, desconhecido, desconhecido, desconhecido)).toBe(false);
    expect(await consultar(fora, fora, 'Autarquia Municipal', fora, fora)).toBe(false);
    expect(await consultar(fora)).toBe(true);
    // Limite de consultas: para já na primeira.
    const limitada = watchLookup(async () => { throw new CnpjLookupError('CNPJ_RATE_LIMITED', 'limite', 429); });
    await limitada.lookup!('11222333000181').catch(() => undefined);
    expect(limitada.isDown()).toBe(true);
    expect(watchLookup(null).lookup).toBeNull();
  });

  it('para fora vai só o CNPJ, no endereço da consulta: sem corpo, sem nome, sem empresa', async () => {
    const pedidos: Array<{ method: string; url: string; headers: Record<string, unknown>; body: string }> = [];
    const base = createServer((request, response) => {
      let body = '';
      request.on('data', (part) => { body += String(part); });
      request.on('end', () => {
        pedidos.push({ method: request.method!, url: request.url!, headers: request.headers, body });
        response.setHeader('content-type', 'application/json').end(JSON.stringify({ cnpj: '11222333000181', razao_social: 'SINTETICO', cnae_fiscal: 8411600, natureza_juridica: 'Autarquia Municipal', uf: 'SP' }));
      });
    });
    await new Promise<void>((resolve) => { base.listen(0, '127.0.0.1', resolve); });
    try {
      const { port } = base.address() as AddressInfo;
      const lookup = cnpjNatureLookup({ NODE_ENV: 'test', CNPJ_LOOKUP_BASE_URL: `http://127.0.0.1:${port}/cnpj/v1`, CNPJ_LOOKUP_ALLOW_LOOPBACK: true }, { now: () => new Date() })!;
      expect((await lookup('11222333000181')).legalNature).toBe('Autarquia Municipal');
    } finally {
      await new Promise((resolve) => { base.close(resolve); });
    }
    expect(pedidos.map(({ method, url, body }) => [method, url.split('/').at(-1), body])).toEqual([['GET', '11222333000181', '']]);
    expect(JSON.stringify(pedidos[0]!.headers)).not.toMatch(/cookie|authorization|tenant|company|hospital/iu);
  });

  it('base que limita as consultas todo dia: a rotina para, ninguém fica marcado, e os dias seguintes continuam por outros clientes até passar por todos', async () => {
    const muitos = Array.from({ length: 10 }, (_, index) => cliente(10 + index));
    const vistos = new Set<string>();
    for (let dia = 0; dia < 10; dia += 1) {
      let feitas = 0;
      const { consultados, report } = await rodar(new Date(Date.UTC(2026, 11, 5 + dia, 15)).toISOString(), muitos, { max: 4, down: () => { feitas += 1; return feitas >= 1; } });
      expect(consultados).toHaveLength(1);
      expect(report).toEqual({ processed: 0, failed: 1 });
      consultados.forEach((item) => vistos.add(item));
    }
    expect(vistos.size).toBe(10);
  });

  it('com mais clientes do que cabe num dia, os dias seguintes chegam aos outros', async () => {
    const muitos = Array.from({ length: 5 }, (_, index) => cliente(10 + index));
    const vistos = new Set<string>();
    for (const dia of ['05', '06', '07']) {
      const { consultados } = await rodar(`2026-12-${dia}T15:00:00.000Z`, muitos, { max: 2 });
      expect(consultados).toHaveLength(2);
      consultados.forEach((item) => vistos.add(item));
    }
    expect(vistos.size).toBe(5);
  });
});

describe('GET /api/fiscal/v2/alerts/buyers-to-identify', () => {
  const closers: Array<() => Promise<unknown>> = [];
  afterEach(async () => { await Promise.all(closers.splice(0).map((close) => close())); vi.restoreAllMocks(); });

  function preset(actorId: AccessTestMember): EffectiveAccess {
    const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[actorId].preset];
    return { profileId: `preset:${actorId}`, profileName: profile.name, isOwner: profile.isOwner,
      grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
  }
  async function app() {
    const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalBell: { buyers: fonte(), clock: { now: () => new Date('2027-02-10T15:00:00.000Z') } } } as Parameters<typeof buildTestApp>[1]);
    await context.app.ready();
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
    closers.push(() => context.close());
    return { app: context.app, get: (actor: AccessTestMember, search = '') => sendAs(context.app, actor, { method: 'GET', url: `${URL_PATH}${search}` }) };
  }
  const data = (response: { body: string }) => JSON.parse(response.body).data as BuyersToIdentifyView;

  it('o dono vê os da empresa dele, com página; o contrato da API declara todos os campos', async () => {
    const { app: server, get } = await app();
    const response = await get('dono-1', '?limit=1');
    expect(response.statusCode, response.body).toBe(200);
    const body = data(response);
    // A venda e a cobrança do contrato só param quando CBS e IBS passam a ser cobrados, não no dia da trava da nota.
    expect(body).toMatchObject({ startsOn: REFORM_CHARGE_SINCE, started: false, notify: true, total: 4, unanswered: 3, publicBodies: 1, restricted: false, items: [{ partyId: id(1) }] });
    const schema = JSON.parse(JSON.stringify(server.swagger())).paths[URL_PATH].get.responses['200'].content['application/json'].schema.properties.data;
    expect(Object.keys(body).sort()).toEqual(Object.keys(schema.properties).sort());
    expect(Object.keys(body.items[0]!).sort()).toEqual(Object.keys(schema.properties.items.items.properties).sort());
  });

  it('quem só vê os próprios registros recebe a lista vazia, marcada como restrita', async () => {
    expect(data(await (await app()).get('vendedor-1'))).toMatchObject({ restricted: true, notify: false, total: 0, unanswered: 0, publicBodies: 0, items: [] });
  });

  it('filtro fora do formato → 400; perfil sem notas fiscais → 403; sem sessão → 401', async () => {
    const { app: server, get } = await app();
    for (const search of ['?limit=0', '?limit=201', '?offset=-1', '?companyId=company-2']) expect((await get('dono-1', search)).statusCode, search).toBe(400);
    const denied = await get('atendente-1');
    expect([denied.statusCode, errorCode(denied.body)]).toEqual([403, expect.stringMatching(/^ACCESS_/u)]);
    expect((await server.inject({ method: 'GET', url: URL_PATH })).statusCode).toBe(401);
  });
});
