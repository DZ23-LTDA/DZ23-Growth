import { describe, expect, it } from 'vitest';

import {
  COMPANY_DAY_CENTS, DEFAULT_LIMITS, checkUse, choiceOf, connectionAllows, groupOptions, limitReason, newsFor, nextPermission, offeredPairs, pairsForChoice, usageOf, withdrawnGroups,
} from '../api/src/connection-permissions/index.js';
import { ACTIONS_BY_CLOSED_VERSION, CATALOG_VERSION, FUNCTION_GROUPS, versionProblem } from '../api/src/function-catalog/index.js';
import { SCOPE_GROUPS } from '../shared/src/public-scopes.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { ConnectionCard, ConnectionState, ConnectionViewer, DayUsage, PermissionsInput } from '../api/src/connection-permissions/index.js';

/* F7-K2 (REQ-F7-032, 050 e 075; R-F7-71, 76 e 79): as regras puras do que a conexão pode. O banco está em f7-conexoes-permissoes.integration.test.ts. */
const card = (over: Partial<ConnectionCard> = {}): ConnectionCard => ({
  key: 'vendas.criar', title: 'Criar venda', route: 'POST /api/sales', groups: ['vender_cobrar'], area: 'vendas', risk: 'alto', since: 1, ...over,
});
const read = (over: Partial<ConnectionCard> = {}) => card({ key: 'vendas.lista', title: 'Vendas', route: 'GET /api/sales', groups: ['consultar'], risk: 'leitura', ...over });
const CARDS = [
  read(), read({ key: 'financeiro.titulos', area: 'financeiro' }), card(), card({ key: 'notas.emitir', groups: ['vender_cobrar', 'fiscal'], area: 'fiscal' }),
  card({ key: 'financeiro.pagar', groups: ['financeiro'], area: 'financeiro' }),
];
const access = (over: Partial<EffectiveAccess> = {}): EffectiveAccess => ({
  profileId: 'p', profileName: 'SINTETICO', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' }, grants: [{ resource: 'sales', actions: ['view', 'create'], ownOnly: false }], ...over,
});
const OWNER = access({ isOwner: true, grants: [] });
const state = (over: Partial<ConnectionState> = {}): ConnectionState => ({
  tenantId: 't', companyId: 'c', id: 'x', kind: 'aplicativo', name: 'App SINTETICO', ownerId: 'ana', configured: true, closed: false, resource: 'mcp', grantGroups: [],
  allowed: ['consultar.vendas', 'vender_cobrar.vendas'], catalogVersion: 1, limits: DEFAULT_LIMITS, pausedAt: null, pausedBy: null, ...over,
});
const ON = { mcpEnabled: true, stopped: false };
const day = (over: Partial<DayUsage> = {}): DayUsage => ({ connectionCents: 0, companyCents: 0, invoices: 0, messages: 0, deletions: 0, ...over });

describe('F7-K2: grupos e áreas', () => {
  it('os grupos dos escopos são os mesmos do catálogo', () => {
    expect([...SCOPE_GROUPS]).toEqual([...FUNCTION_GROUPS]);
  });

  it('só consultar, dia a dia e tudo saem do que existe e do que a pessoa alcança', () => {
    const offered = offeredPairs(CARDS, 'ana', OWNER);
    expect(pairsForChoice('consultar', offered)).toEqual(['consultar.financeiro', 'consultar.vendas']);
    expect(pairsForChoice('dia_a_dia', offered)).toEqual(['consultar.financeiro', 'consultar.vendas', 'fiscal.fiscal', 'vender_cobrar.fiscal', 'vender_cobrar.vendas']);
    expect(pairsForChoice('tudo', offered)).toContain('financeiro.financeiro');
    expect(offeredPairs(CARDS, 'ana', access())).toEqual(['consultar.vendas', 'vender_cobrar.vendas']);
    expect(choiceOf(pairsForChoice('consultar', offered), offered)).toBe('consultar');
    expect(choiceOf(['consultar.vendas'], offered)).toBe('personalizado');
  });

  it('grupo que a pessoa não alcança aparece apagado, com o motivo; grupo sem função nenhuma não aparece', () => {
    const options = groupOptions(CARDS, 'ana', access());
    expect(options.map((item) => item.group)).toEqual(['consultar', 'vender_cobrar', 'fiscal', 'financeiro']);
    expect(options.find((item) => item.group === 'financeiro')).toMatchObject({ available: false, reason: expect.stringContaining('seu perfil') });
    expect(options.find((item) => item.group === 'consultar')).toMatchObject({ available: true, areas: [{ area: 'financeiro', available: false }, { area: 'vendas', available: true }] });
  });

  it('função de dois grupos exige os dois, na mesma área', () => {
    const both = card({ key: 'notas.emitir', groups: ['vender_cobrar', 'fiscal'], area: 'fiscal' });
    expect(connectionAllows(state({ allowed: ['fiscal.fiscal'] }), both)).toBe(false);
    expect(connectionAllows(state({ allowed: ['fiscal.fiscal', 'vender_cobrar.vendas'] }), both)).toBe(false);
    expect(connectionAllows(state({ allowed: ['fiscal.fiscal', 'vender_cobrar.fiscal'] }), both)).toBe(true);
  });

  it('ação mais nova que a autorização não liga sozinha, nem em grupo e área já ligados; a tela a mostra como novidade', () => {
    const newer = card({ key: 'vendas.nova_acao', since: 2 });
    expect(connectionAllows(state(), newer)).toBe(false);
    expect(connectionAllows(state({ catalogVersion: 2 }), newer)).toBe(true);
    expect(newsFor(state(), [...CARDS, newer]).map((item) => item.key)).toEqual(['vendas.nova_acao']);
    expect(newsFor(state({ allowed: ['consultar.vendas'] }), [...CARDS, newer])).toEqual([]);
    expect(checkUse(state(), newer, ON)).toMatchObject({ status: 'recusado', reason: 'funcao_nova' });
  });

  it('grupo que o aplicativo devolveu na renovação fica fora', () => {
    expect(withdrawnGroups(['consultar', 'fiscal'], ['grupo:consultar'])).toEqual(['fiscal']);
    expect(connectionAllows(state(), card(), ['vender_cobrar'])).toBe(false);
  });
});

describe('F7-K2: quando recusa e quando pede toque', () => {
  it.each([
    ['conexão desfeita', state({ closed: true }), ON, 'conexao_encerrada'], ['pausada', state({ pausedAt: new Date() }), ON, 'conexao_pausada'],
    ['IA desligada na empresa', state(), { ...ON, mcpEnabled: false }, 'assistentes_desligados'], ['desligamento geral', state(), { ...ON, stopped: true }, 'desligamento_geral'],
    ['conexão antiga, sem escolha', state({ configured: false, allowed: [] }), ON, 'funcao_nao_ligada'],
  ])('%s → recusado', (_name, connection, company, reason) => {
    expect(checkUse(connection, card(), company)).toMatchObject({ status: 'recusado', reason });
  });

  it('dinheiro para fora e mudança de acesso pedem toque, qualquer que seja o limite', () => {
    for (const exception of ['dinheiro', 'acesso', 'aprovacao'] as const) expect(checkUse(state(), card({ risk: 'tela', exception }), ON)).toMatchObject({ status: 'precisa_toque', reason: 'sempre_na_tela' });
    expect(checkUse(state({ resource: 'api' }), card(), { ...ON, mcpEnabled: false })).toEqual({ status: 'ok' });
  });

  it('padrões: R$ 5.000 por ação, R$ 20.000 por dia, R$ 50.000 por empresa, 50 notas, 100 mensagens, 20 exclusões, 20 itens', () => {
    expect(DEFAULT_LIMITS).toEqual({ perActionCents: 500_000, perDayCents: 2_000_000, invoicesPerDay: 50, messagesPerDay: 100, deletionsPerDay: 20, bulkItems: 20 });
    expect(COMPANY_DAY_CENTS).toBe(5_000_000);
  });

  it.each([
    ['no limite por ação passa', usageOf(card(), 500_000), day(), null], ['um centavo acima', usageOf(card(), 500_001), day(), 'limite_por_acao'],
    ['valor desconhecido', usageOf(card(), null), day(), 'valor_desconhecido'], ['no limite do dia passa', usageOf(card(), 1), day({ connectionCents: 1_999_999 }), null],
    ['dia da conexão', usageOf(card(), 2), day({ connectionCents: 1_999_999 }), 'limite_do_dia'], ['dia da empresa', usageOf(card(), 2), day({ companyCents: 4_999_999 }), 'limite_da_empresa'],
    ['notas', usageOf(card({ groups: ['fiscal'] }), 0), day({ invoices: 50 }), 'limite_de_notas'], ['mensagens', usageOf(card({ groups: ['mensagens'] }), 'sem_valor', 3), day({ messages: 98 }), 'limite_de_mensagens'],
    ['exclusões', usageOf(card({ route: 'DELETE /api/sales/:id' }), 'sem_valor'), day({ deletions: 20 }), 'limite_de_exclusoes'], ['itens em massa', usageOf(card(), 0, 21), day(), 'itens_demais'],
    ['a ficha pede menos itens', usageOf(card({ maxItems: 5 }), 0, 6), day(), 'itens_demais'],
  ])('limite: %s', (_name, usage, used, reason) => {
    expect(limitReason(usage, used, DEFAULT_LIMITS, COMPANY_DAY_CENTS)).toBe(reason);
  });

  it('valor quebrado, negativo ou grande demais não entra na conta: é erro', () => {
    for (const bad of [10.5, -1, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) expect(() => usageOf(card(), bad)).toThrow('CONNECTION_USAGE_INVALID');
    for (const bad of [0, 1.5, -2]) expect(() => usageOf(card(), 0, bad)).toThrow('CONNECTION_USAGE_INVALID');
  });
});

describe('F7-K2: quem muda o quê', () => {
  const ana: ConnectionViewer = { tenantId: 't', companyId: 'c', userId: 'ana', admin: false, access: access(), recentSession: true };
  const dona: ConnectionViewer = { ...ana, userId: 'dona', admin: true, access: OWNER };
  const change = (viewer: ConnectionViewer, input: PermissionsInput, from = state(), version = 1) => nextPermission(from, input, viewer, CARDS, version);
  const code = (work: () => unknown) => { try { work(); return 'ok'; } catch (error) { return (error as { code: string }).code; } };

  it('a própria pessoa liga até o seu perfil; quem administra não liga função na conexão dos outros, só desliga', () => {
    const start = state({ allowed: ['consultar.vendas'] });
    expect(change(ana, { choice: 'tudo' }, start)).toMatchObject({ increases: true, next: { allowed: ['consultar.vendas', 'vender_cobrar.vendas'] } });
    expect(code(() => change(ana, { allowed: ['financeiro.financeiro'] }, start))).toBe('CONNECTION_ABOVE_PROFILE');
    expect(code(() => change(dona, { allowed: ['consultar.vendas', 'vender_cobrar.vendas'] }, start))).toBe('CONNECTION_OWNER_ONLY');
    expect(change(dona, { choice: 'tudo' }, start)).toMatchObject({ increases: false, next: { allowed: ['consultar.vendas'] } });
    expect(change(dona, { choice: 'consultar' })).toMatchObject({ increases: false, next: { allowed: ['consultar.vendas'] } });
    expect(code(() => change(ana, { allowed: ['consultar.lojas'] }))).toBe('CONNECTION_FUNCTION_UNKNOWN');
    expect(code(() => change(ana, { allowed: ['consultar.vendas.x'] }))).toBe('CONNECTION_FUNCTION_UNKNOWN');
  });

  it('limite só por quem administra; subir aumenta o poder, descer não', () => {
    expect(code(() => change(ana, { limits: { perDayCents: 1 } }))).toBe('CONNECTION_ADMIN_REQUIRED');
    expect(change(dona, { limits: { perDayCents: 2_000_001 } }).increases).toBe(true);
    expect(change(dona, { limits: { perDayCents: 1, bulkItems: 5 } })).toMatchObject({ increases: false, next: { limits: { perDayCents: 1, bulkItems: 5, perActionCents: 500_000 } } });
    expect(change(dona, { limits: { perDayCents: 1, bulkItems: 21 } }).increases).toBe(true);
  });

  it('novidade só entra com o clique da própria pessoa; ligar outro grupo não sobe a versão de carona', () => {
    expect(change(ana, { catalogVersion: 2 }, state(), 2)).toMatchObject({ increases: true, next: { catalogVersion: 2 } });
    expect(code(() => change(dona, { catalogVersion: 2 }, state(), 2))).toBe('CONNECTION_OWNER_ONLY');
    expect(change(ana, { choice: 'tudo' }, state({ allowed: ['consultar.vendas'] }), 2).next.catalogVersion).toBe(1);
    expect(change(ana, { choice: 'consultar' }, state({ configured: false, allowed: [] }), 2).next.catalogVersion).toBe(2);
    for (const version of [2, 5]) expect(code(() => change(ana, { catalogVersion: version }))).toBe('CONNECTION_CATALOG_CHANGED');
    expect(code(() => change(ana, { catalogVersion: 1 }, state({ catalogVersion: 2 }), 2))).toBe('CONNECTION_CATALOG_CHANGED');
  });
});

describe('F7-K2: versão do catálogo', () => {
  it('versão tem de existir, e ação não entra numa versão já fechada', () => {
    expect(versionProblem(card(), 1, {})).toBeUndefined();
    for (const since of [0, 2, 1.5]) expect(versionProblem(card({ since }), 1, {})).toContain('versão');
    const closed = { 1: ['vendas.criar'] };
    expect(versionProblem(card(), 2, closed)).toBeUndefined();
    expect(versionProblem(card({ key: 'vendas.escondida' }), 2, closed)).toContain('fechada');
    expect(versionProblem(read({ key: 'vendas.outra_lista' }), 2, closed)).toBeUndefined();
  });

  it('toda versão anterior à atual está fechada', () => {
    expect(Object.keys(ACTIONS_BY_CLOSED_VERSION).map(Number)).toEqual(Array.from({ length: CATALOG_VERSION - 1 }, (_item, index) => index + 1));
  });
});
