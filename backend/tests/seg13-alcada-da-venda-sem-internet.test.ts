import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { OfflineSyncService } from '../api/src/pos/offline-sync/index.js';
import { buildTestApp } from './helpers/app.js';
import { NOW, fakeOfflineSync } from './helpers/pos-offline-sync-fake.js';
import { PRODUTO, companyId, shiftId, tenantId, terminalId } from './helpers/pos-sale-v2-fake.js';

import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { PosSyncPluginDependencies } from '../api/src/plugins/pos-sync.js';
import type { EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * SEG-13: a venda feita sem internet sempre entra; o servidor confere a alçada de desconto e, acima dela, a venda fica "precisa de
 * aprovação do gerente" até OUTRA pessoa com a permissão decidir. O item custa 5 000 centavos (1,5 × 3 333, meio-par).
 * Dados SINTETICOS.
 */
const people = { 'dono-1': 'dono', 'gerente-1': 'administrador', 'caixa-1': 'operador_caixa' } as const satisfies Record<string, PresetProfileKey>;
type Person = keyof typeof people;
type Approval = { state: string; diffCents: number; decidedBy: string | null; reason: string | null } | null;
type Row = { id: string; state: string; saleId: string | null; deviceId: string; operatorName: string | null; approval: Approval };
type Body = { data?: { result?: Record<string, unknown>; items?: Row[]; nextCursor?: string | null; offlineSale?: Row; offlineApprovals?: { count: number } }; error?: { code?: string } };

function accessOf(person: Person): EffectiveAccess {
  const preset = PRESET_PROFILES[people[person]];
  return {
    profileId: person, profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

let close: (() => Promise<unknown>) | undefined;
afterEach(async () => { vi.restoreAllMocks(); await close?.(); close = undefined; });

type Grant = EffectiveAccess['grants'][number];
/** A concessão da pessoa sobre um recurso passa a valer só para o que é dela. */
const onlyOwn = (person: Person, resource: Grant['resource']): EffectiveAccess => {
  const access = accessOf(person);
  return { ...access, isOwner: false, grants: access.grants.map((grant) => (grant.resource === resource ? { ...grant, ownOnly: true } : grant)) };
};

async function pos(options: { maxDiscountBp?: number; seller?: Person; shiftOwner?: Person; access?: Partial<Record<Person, EffectiveAccess>>; accessUntil?: PosSyncPluginDependencies['accessUntil'] } = {}) {
  const ids = Object.keys(people) as Person[];
  const seller = options.seller ?? 'caixa-1';
  const env = fakeOfflineSync({ shiftOwner: options.shiftOwner ?? seller, ...(options.maxDiscountBp === undefined ? {} : { maxDiscountBp: options.maxDiscountBp }) });
  const trail: Array<{ action: string; after: Record<string, unknown> }> = [];
  const audit = { record: async (_request: unknown, event: { action: string; after?: Record<string, unknown> }) => {
    trail.push({ action: event.action, after: event.after ?? {} });
  } } as unknown as AuditSink;
  const context = await buildTestApp({}, {
    posSync: { backend: env.backend, audit, requireModule: async () => undefined, ownerBusinessUnitIds: async () => [], now: () => new Date(NOW), salesSync: async () => true, ...(options.accessUntil ? { accessUntil: options.accessUntil } : {}) },
    posOverview: { requireModule: async () => undefined, ownerBusinessUnitIds: async () => [], now: () => new Date(NOW), reader: { read: async (_scope, query) => ({
      openCount: 0, longOpenCount: 0, longOpen: [], offlinePendingCount: 0,
      ...(query.approvals ? { offlineApprovalCount: [...env.offline.values()].filter((row) => row.approval?.state === 'pendente').length } : {}),
    }) } },
    usersFallbackData: { users: ids.map((id) => ({ id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id }, createdAt: NOW, updatedAt: NOW })) },
    membershipFallbackData: {
      tenantMemberships: ids.map((id) => ({ actorId: id, tenantId, role: 'operator', status: 'active' as const })),
      companyMemberships: ids.map((id) => ({ actorId: id, tenantId, companyId, role: 'manager', status: 'active' as const })),
    },
  });
  close = () => context.app.close();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => options.access?.[request.actor!.id as Person] ?? accessOf(request.actor!.id as Person));
  const call = async (person: Person, method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => {
    const now = Math.floor(Date.now() / 1000);
    const claims: Partial<JwtClaimsPayload> = { tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId, tenantId }] };
    const token = await new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
      .setSubject(person).setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
    const response = await context.app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    return { status: response.statusCode, body: response.json() as Body };
  };
  const deviceId = randomUUID();
  expect((await call(seller, 'POST', '/api/pos/v2/devices', { deviceId, terminalId })).status).toBe(201);
  const send = async (unitPriceCents: number, extra: Record<string, unknown> = {}, productId = PRODUTO) => {
    const totalCents = { 1: 2, 2999: 4498, 3000: 4500, 3333: 5000, 4000: 6000 }[unitPriceCents]!;
    const response = await call(seller, 'POST', `/api/pos/v2/devices/${deviceId}/sales`, {
      deviceId, clientSaleId: randomUUID(), terminalId, shiftId, vendor: 'Bia SINTETICO',
      items: [{ productId, qtyMilli: 1500, unitPriceCents, discountCents: 0, name: 'Caneta SINTETICO' }], discountCents: 0,
      payments: [{ method: 'dinheiro', amountCents: totalCents }], changeCents: 0, offline: { soldAt: '2026-12-14T12:30:00.000Z' }, ...extra,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body.data!.result!;
  };
  const list = async (person: Person, query = '') => (await call(person, 'GET', `/api/pos/v2/offline-sales${query}`)).body.data!.items!;
  return { env, trail, call, deviceId, send, list };
}

describe('SEG-13: alçada da venda feita sem internet', () => {
  it('abaixo do permitido: a venda entra e fica à espera do gerente, com a diferença em centavos, quem vendeu e o aparelho', async () => {
    const { env, trail, send, list, deviceId } = await pos({ maxDiscountBp: 1_000 });
    const result = await send(1);
    expect(result).toMatchObject({ state: 'aceita', approval: { state: 'pendente', diffCents: 4998 } });
    expect(env.sales.size).toBe(1);
    expect(await list('dono-1', '?approval=pendente')).toMatchObject([{ id: result.offlineSaleId, saleId: result.saleId, deviceId, operatorName: 'Caixa 1',
      approval: { state: 'pendente', diffCents: 4998, decidedBy: null } }]);
    expect(trail.filter((event) => event.action === 'pos.offline_sale.approval_requested')).toMatchObject([{ after: { diferencaCents: 4998, aparelho: deviceId } }]);
  });

  it('no limite, acima do catálogo ou em empresa sem limite configurado a venda entra sem pedir aprovação', async () => {
    const limited = await pos({ maxDiscountBp: 1_000 });
    for (const price of [3000, 3333, 4000]) expect(await limited.send(price), String(price)).toMatchObject({ state: 'aceita', approval: null });
    expect(await limited.send(2999)).toMatchObject({ approval: { state: 'pendente', diffCents: 502 } });
    await close?.();
    expect(await (await pos()).send(1)).toMatchObject({ state: 'aceita', approval: null });
  });

  it('item cobrado acima do catálogo não compensa o que saiu abaixo, e item fora do catálogo espera a conferência', async () => {
    const { send } = await pos({ maxDiscountBp: 1_000 });
    const mixed = await send(1, {
      items: [{ productId: PRODUTO, qtyMilli: 1500, unitPriceCents: 1, discountCents: 0 }, { productId: PRODUTO, qtyMilli: 1500, unitPriceCents: 6666, discountCents: 0 }],
      payments: [{ method: 'dinheiro', amountCents: 10_001 }],
    });
    expect(mixed).toMatchObject({ approval: { state: 'pendente', diffCents: 4998 } });
    expect(await send(3333, {}, randomUUID())).toMatchObject({ state: 'pendencia_estoque', approval: { state: 'pendente', diffCents: 0 } });
  });

  it('aprovar e contestar são de outra pessoa com a permissão, uma vez só, com histórico; a venda não muda', async () => {
    const { env, trail, send, call, list } = await pos({ maxDiscountBp: 1_000 });
    const first = String((await send(1)).offlineSaleId);
    const second = String((await send(1)).offlineSaleId);
    const url = (id: string, kind: 'approve' | 'contest') => `/api/pos/v2/offline-sales/${id}/${kind}`;
    expect((await call('caixa-1', 'POST', url(first, 'approve'), {})).status).toBe(403);
    expect((await call('gerente-1', 'POST', url(first, 'contest'), { reason: 'curto' })).body.error?.code).toBe('POS_OFFLINE_REASON_REQUIRED');
    const approved = await call('gerente-1', 'POST', url(first, 'approve'), {});
    expect([approved.status, approved.body.data?.offlineSale?.approval]).toMatchObject([200, { state: 'aprovada', decidedBy: 'gerente-1', diffCents: 4998 }]);
    expect((await call('dono-1', 'POST', url(first, 'contest'), { reason: 'Mudou de ideia SINTETICO' })).body.error?.code).toBe('POS_OFFLINE_APPROVAL_NOT_PENDING');
    const contested = await call('dono-1', 'POST', url(second, 'contest'), { reason: 'Preço muito abaixo da tabela SINTETICO' });
    expect(contested.body.data?.offlineSale?.approval).toMatchObject({ state: 'contestada', decidedBy: 'dono-1', reason: 'Preço muito abaixo da tabela SINTETICO' });
    expect(await list('dono-1', '?approval=pendente')).toEqual([]);
    expect(env.sales.size).toBe(2);
    expect([...env.sales.values()].map((sale) => sale.status)).toEqual(['concluida', 'concluida']);
    expect(trail.map((event) => event.action)).toEqual(expect.arrayContaining(['pos.offline_sale.approval_approved', 'pos.offline_sale.approval_contested']));
  });

  it('sem a permissão de aprovar, a rota e também o serviço recusam, e nada é decidido', async () => {
    const { env, send, call } = await pos({ maxDiscountBp: 1_000 });
    const id = String((await send(1)).offlineSaleId);
    const service = new OfflineSyncService<unknown>(env.backend, { now: () => new Date(NOW) });
    const ctx = { scope: { tenantId, companyId, businessUnitIds: [] }, actorId: 'outra-pessoa', ownerOnly: false, foreignShift: 'not_found' as const, audit: async () => undefined };
    for (const kind of ['approve', 'contest']) expect((await call('caixa-1', 'POST', `/api/pos/v2/offline-sales/${id}/${kind}`, { reason: 'Motivo longo SINTETICO' })).status).toBe(403);
    for (const extra of [{}, { canApproveDiscount: true }]) {
      await expect(service.decideApproval({ ...ctx, ...extra }, id, { kind: 'aprovar' })).rejects.toMatchObject({ code: 'ACCESS_ACTION_DENIED' });
      await expect(service.decideApproval({ ...ctx, ...extra }, id, { kind: 'contestar', reason: 'Motivo longo SINTETICO' })).rejects.toMatchObject({ code: 'ACCESS_ACTION_DENIED' });
    }
    expect(env.offline.get(id)?.approval?.state).toBe('pendente');
  });

  it('contestar exige motivo de 10 a 500 letras; vazio, só espaço, curto ou longo demais não grava nada', async () => {
    const { env, send, call } = await pos({ maxDiscountBp: 1_000 });
    const id = String((await send(1)).offlineSaleId);
    for (const reason of ['', '          ', '123456789', '  123456789  ', 'x'.repeat(501), undefined]) {
      const refused = await call('dono-1', 'POST', `/api/pos/v2/offline-sales/${id}/contest`, reason === undefined ? {} : { reason });
      expect([400, 422], String(reason)).toContain(refused.status);
    }
    expect(env.offline.get(id)?.approval).toMatchObject({ state: 'pendente', reason: null });
  });

  it('a contagem do início e a lista mostram as mesmas vendas a quem aprova, e nada a quem não aprova', async () => {
    const both = async (access: Partial<Record<Person, EffectiveAccess>>, person: Person) => {
      const { send, call, list } = await pos({ maxDiscountBp: 1_000, access });
      await send(1);
      const count = (await call(person, 'GET', '/api/pos/v2/overview')).body.data!.offlineApprovals?.count ?? null;
      const result = [count, (await list(person, '?approval=pendente')).length, (await list(person)).length];
      await close?.();
      return result;
    };
    expect(await both({}, 'gerente-1')).toEqual([1, 1, 1]);
    // Vê só os próprios turnos no caixa, mas aprova as vendas da empresa: a fila de aprovação é a mesma da contagem.
    expect(await both({ 'gerente-1': onlyOwn('gerente-1', 'pos') }, 'gerente-1')).toEqual([1, 1, 0]);
    // Aprova só o que é dele: não decide venda de outra pessoa, então não há o que contar.
    const own = onlyOwn('gerente-1', 'sales');
    expect(await both({ 'gerente-1': { ...own, grants: onlyOwn('gerente-1', 'pos').grants.map((grant) => (grant.resource === 'sales' ? { ...grant, ownOnly: true } : grant)) } }, 'gerente-1')).toEqual([null, 0, 0]);
    expect((await both({}, 'caixa-1'))[0]).toBeNull();
  });

  it('a lista de aprovações vem em páginas até a última venda', async () => {
    const { send, call } = await pos({ maxDiscountBp: 1_000 });
    for (let index = 0; index < 5; index += 1) await send(1);
    const seen = new Set<string>();
    let cursor: string | null | undefined = '';
    for (let page = 0; page < 3; page += 1) {
      const { body } = await call('dono-1', 'GET', `/api/pos/v2/offline-sales?approval=pendente&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      for (const row of body.data!.items!) seen.add(row.id);
      cursor = body.data!.nextCursor;
    }
    expect([seen.size, cursor]).toEqual([5, null]);
  });

  it('quem aprova só dispensa a espera na venda do próprio turno; a do turno de outra pessoa espera a decisão', async () => {
    const own = await pos({ maxDiscountBp: 1_000, seller: 'gerente-1' });
    expect(await own.send(1)).toMatchObject({ approval: null });
    await close?.();
    const other = await pos({ maxDiscountBp: 1_000, seller: 'gerente-1', shiftOwner: 'caixa-1' });
    expect(await other.send(1)).toMatchObject({ approval: { state: 'pendente', diffCents: 4998 } });
  });

  it('quem vendeu não decide a própria venda, mesmo com a permissão', async () => {
    const { env, send, call } = await pos({ maxDiscountBp: 1_000, seller: 'gerente-1' });
    // Quem tem a permissão vende abaixo do limite sem pedir aprovação, como na venda com internet.
    expect(await send(1)).toMatchObject({ approval: null });
    const [row] = [...env.offline.values()];
    env.offline.set(row!.id, { ...row!, approval: { state: 'pendente', diffCents: 4998, decidedAt: null, decidedBy: null, reason: null } });
    const own = await call('gerente-1', 'POST', `/api/pos/v2/offline-sales/${row!.id}/approve`, {});
    expect([own.status, own.body.error?.code]).toEqual([403, 'POS_OFFLINE_APPROVAL_OTHER_PERSON']);
    expect((await call('dono-1', 'POST', `/api/pos/v2/offline-sales/${row!.id}/approve`, {})).status).toBe(200);
  });
});

describe('SEG-13: função refeita por migração parte da definição que valia', () => {
  const folder = new URL('../api/src/database/migration/scripts/', import.meta.url);
  const read = (path: string) => readFileSync(new URL(path, folder), 'utf8').replace(/\r\n/gu, '\n');
  const headOf = (name: string) => new RegExp(String.raw`CREATE (?:OR REPLACE )?FUNCTION dz23_private\.${name}\(`, 'u');
  /** O comando inteiro, do nome da função ao fim do corpo. */
  const bodyOf = (text: string, name: string) => {
    const start = headOf(name).exec(text)!.index;
    const tag = /\$\w+\$/u.exec(text.slice(start))![0];
    return text.slice(start, text.indexOf(tag, text.indexOf(tag, start) + tag.length) + tag.length).replace('CREATE OR REPLACE', 'CREATE');
  };
  const previousOf = (file: string, name: string) => readdirSync(folder).filter((other) => other.endsWith('.sql') && other < file && headOf(name).test(read(other))).sort().at(-1)!;
  // O terceiro valor são as linhas que mudaram de propósito, conferidas pelos testes no banco.
  const cases: Array<[string, string, RegExp]> = [
    ['20261229000210_seg_alcada_da_venda_sem_internet.sql', 'f5_pos_offline_sales_guard', /OLD\.(?:resolved_at IS NOT NULL|state)|resolution/u],
    ['20261229000240_seg_motivo_da_decisao_na_anonimizacao.sql', 'f5_pos_offline_sales_guard', /ARRAY\['payload', 'updated_at'|jsonb_typeof\(NEW\.payload|^--/u],
    ['20261229000240_seg_motivo_da_decisao_na_anonimizacao.sql', 'f5_privacy_pos_consumer_texts', /^$/u],
    ['20261229000240_seg_motivo_da_decisao_na_anonimizacao.sql', 'f5_anonymize_party_pos', /f5_contains_card_number|Origem do texto desconhecida|'offlineSalesRedacted', c_offline\)/u],
  ];

  it.each(cases)('%s, %s: a volta devolve exatamente a definição anterior e a ida não perde nada dela', (file, name, changed) => {
    const before = bodyOf(read(previousOf(file, name)), name);
    expect(bodyOf(read(`down/${file}`), name)).toBe(before);
    const current = bodyOf(read(file), name);
    const missing = before.split('\n').map((line) => line.replace(/ THEN$/u, '').trim()).filter((line) => !/\$\w+\$$/u.test(line) && !current.includes(line) && !changed.test(line));
    expect(missing).toEqual([]);
  });

  it('a guarda continua reconhecendo a anonimização do titular', () => {
    for (const [file, name] of cases.slice(0, 2)) expect(bodyOf(read(file), name)).toContain("current_setting('dz23.f5_lgpd_pos', true)");
  });

  it('o sinal diz ao aparelho até quando ele vende sem internet, pela assinatura que o servidor lê', async () => {
    const answers: Array<() => Promise<{ allowed: boolean; endsAt?: string }>> = [
      async () => ({ allowed: true }), async () => ({ allowed: true, endsAt: '2026-12-14T18:00:00.000Z' }), async () => ({ allowed: false }), async () => { throw new Error('cobrança fora do ar SINTETICO'); },
    ];
    const { call, deviceId } = await pos({ accessUntil: () => answers.shift()!() });
    const beat = async () => {
      const { status, body } = await call('caixa-1', 'POST', `/api/pos/v2/devices/${deviceId}/heartbeat`, { terminalId, pendingCount: 0, oldestSoldAt: null });
      expect(status).toBe(200);
      return body.data as { sellUntil?: string | null; serverTime: string; queueMaxCents: number };
    };
    expect(await beat()).toMatchObject({ sellUntil: null, queueMaxCents: 10_000_000 });
    expect(await beat()).toMatchObject({ sellUntil: '2026-12-14T18:00:00.000Z' });
    expect(await beat()).toMatchObject({ sellUntil: NOW, serverTime: NOW });
    expect(await beat()).not.toHaveProperty('sellUntil');
  });
});
