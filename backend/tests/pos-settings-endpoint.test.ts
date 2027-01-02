import { afterEach, describe, expect, it, vi } from 'vitest';

import { F5_OWN_SCOPE } from '../api/src/access-control/route-inventory/f5-own-scope.js';
import { posTerminalsRouteAccess } from '../api/src/access-control/route-inventory/f5-pdv-terminais.js';
import { inMemoryPosSettingsBackend } from '../api/src/pos/settings/pos-settings.service.js';
import { inMemoryTerminalBackend } from '../api/src/pos/terminals/index.js';
import { EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { StoreNoticeReader } from '../api/src/fiscal/payment-integration/store-notice.js';
import type { HttpMethod } from './helpers/access-members.js';

/*
 * Correção O8 (P-D7-c): Configurações › Caixa sobre a tabela `pos_settings` que já existe (uma linha por empresa).
 *   GET /api/pos/v2/settings  caixa: ver      { settings: { offlineSalesEnabled, blindClosing, scaleLabelFormat, updatedAt } }
 *   PUT /api/pos/v2/settings  caixa: aprovar  { idempotencyKey, offlineSalesEnabled, blindClosing, scaleLabelFormat, expectedUpdatedAt }
 * 403 antes do corpo e de qualquer leitura; "só os seus" no PUT → 403 ACCESS_OWN_ONLY (empresa inteira); `expectedUpdatedAt`
 * velho → 409 POS_SETTINGS_STALE; trilha gravada; cria a linha da empresa; formato da etiqueta validado no servidor.
 */
const access = (grants: EffectiveAccess['grants'], isOwner = false): EffectiveAccess => ({
  profileId: 'test:o8-caixa', profileName: 'Teste O8', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const OWNER = access([], true);
const OWN_ONLY_APPROVER = access([{ resource: 'pos', actions: ['view', 'create', 'approve'], ownOnly: true }]);
const CASHIER = access([{ resource: 'pos', actions: ['view', 'create'], ownOnly: true }]);

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length > 0) await closers.pop()!();
});

const AVISO = { uf: 'GO', day: '2027-01-02', message: 'Aviso SINTETICO', source: { label: 'Norma SINTETICA', url: 'https://exemplo.invalid/norma' } };

async function appAs(profile: EffectiveAccess, paymentNotices?: StoreNoticeReader) {
  const settingsBackend = inMemoryPosSettingsBackend({ now: (() => { let tick = Date.parse('2026-12-19T12:00:00.000Z'); return () => new Date(tick += 1_000); })() });
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    posTerminals: { backend: inMemoryTerminalBackend(), settingsBackend, audit, requireModule: async () => undefined, ...(paymentNotices ? { paymentNotices } : {}) },
  });
  await context.app.ready();
  closers.push(() => context.close());
  const forRequest = vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(profile);
  const transactions = vi.spyOn(settingsBackend, 'transaction');
  const send = async (method: HttpMethod, payload?: unknown) => {
    const response = await sendAs(context.app, 'admin-1', { method, url: '/api/pos/v2/settings', ...(payload === undefined ? {} : { payload }) });
    return {
      status: response.statusCode, code: errorCode(response.body),
      body: JSON.parse(response.body) as { data?: { settings?: Record<string, unknown>; replayed?: boolean }; error?: { message?: string } },
    };
  };
  return { send, events, transactions, forRequest };
}

const key = (label: string) => `chave-o8-caixa-${label}-0001`;
const body = (extra: Record<string, unknown> = {}) => ({
  idempotencyKey: key('a'), offlineSalesEnabled: true, blindClosing: true, scaleLabelFormat: null, expectedUpdatedAt: null, ...extra,
});

describe('Correção O8 (P-D7-c): GET/PUT /api/pos/v2/settings', () => {
  it('as duas rotas estão no fragmento f5-pdv-terminais (ver / aprovar) e no escopo "só os seus" (cadastro / empresa)', () => {
    const decisions = Object.fromEntries(['GET /api/pos/v2/settings', 'PUT /api/pos/v2/settings'].map((route) => {
      const decision = posTerminalsRouteAccess.routes[route];
      return [route, decision && decision.kind === 'profile' ? decision.checks : null];
    }));
    expect(decisions).toEqual({ 'GET /api/pos/v2/settings': [['pos', 'view']], 'PUT /api/pos/v2/settings': [['pos', 'approve']] });
    expect([F5_OWN_SCOPE['GET /api/pos/v2/settings'], F5_OWN_SCOPE['PUT /api/pos/v2/settings']]).toEqual(['cadastro', 'empresa']);
  });

  it('403 antes do corpo e de qualquer leitura (perfil vazio; caixa sem aprovar no PUT); "só os seus" no PUT → 403 ACCESS_OWN_ONLY', async () => {
    const empty = await appAs(EMPTY_ACCESS);
    for (const [method, payload] of [['GET', undefined], ['PUT', { lixo: true }]] as const) {
      const response = await empty.send(method, payload);
      expect([response.status, response.code], method).toEqual([403, 'ACCESS_ACTION_DENIED']);
    }
    expect(empty.transactions).not.toHaveBeenCalled();
    const cashier = await appAs(CASHIER);
    expect((await cashier.send('PUT', [])).code).toBe('ACCESS_ACTION_DENIED');
    expect(cashier.transactions).not.toHaveBeenCalled();
    const ownOnly = await appAs(OWN_ONLY_APPROVER);
    const refused = await ownOnly.send('PUT', body());
    expect([refused.status, refused.code]).toEqual([403, 'ACCESS_OWN_ONLY']);
    expect(ownOnly.transactions).not.toHaveBeenCalled();
    expect(ownOnly.events).toEqual([]);
  });

  it('o operador "só os seus" LÊ as configurações (cadastro de trabalho); sem linha gravada → padrão (desligado, sem formato, updatedAt nulo)', async () => {
    const { send } = await appAs(CASHIER);
    const response = await send('GET');
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ settings: { offlineSalesEnabled: false, blindClosing: false, scaleLabelFormat: null, updatedAt: null }, paymentNotices: [] });
  });

  it('o operador recebe junto o aviso do estado sobre cartão e Pix, da empresa da sessão', async () => {
    const asked: unknown[] = [];
    const { send } = await appAs(CASHIER, async (...args) => { asked.push(args); return [AVISO]; });
    expect((await send('GET')).body.data).toMatchObject({ settings: { offlineSalesEnabled: false }, paymentNotices: [AVISO] });
    expect(asked).toEqual([[expect.objectContaining({ companyId: expect.any(String), tenantId: expect.any(String) })]]);
  });

  it('cria a linha da empresa (expectedUpdatedAt nulo), grava a trilha na mesma transação e a leitura devolve o gravado', async () => {
    const { send, events } = await appAs(OWNER);
    const format = { kind: 'peso', codeStart: 1, codeLength: 5, valueStart: 7, valueLength: 5 };
    const saved = await send('PUT', body({ scaleLabelFormat: format }));
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data?.replayed).toBe(false);
    expect(saved.body.data?.settings).toMatchObject({ offlineSalesEnabled: true, blindClosing: true, scaleLabelFormat: format, updatedAt: expect.any(String) });
    expect((await send('GET')).body.data?.settings).toEqual(saved.body.data?.settings);
    expect(events.map((event) => event.action)).toEqual(['pos.settings.updated']);
    expect(events[0]).toMatchObject({
      resource: 'pos_settings',
      before: { offlineSalesEnabled: false, blindClosing: false, scaleLabelFormat: null },
      after: { offlineSalesEnabled: true, blindClosing: true, scaleLabelFormat: format },
    });
  });

  it('expectedUpdatedAt velho → 409 POS_SETTINGS_STALE e nada muda; a mesma gravação repetida → 200 replayed sem nova trilha', async () => {
    const { send, events } = await appAs(OWNER);
    const first = await send('PUT', body());
    const updatedAt = first.body.data!.settings!.updatedAt as string;
    const second = await send('PUT', body({ idempotencyKey: key('b'), blindClosing: false, expectedUpdatedAt: updatedAt }));
    expect(second.status).toBe(200);
    const stale = await send('PUT', body({ idempotencyKey: key('c'), offlineSalesEnabled: false, expectedUpdatedAt: updatedAt }));
    expect([stale.status, stale.code]).toEqual([409, 'POS_SETTINGS_STALE']);
    expect(stale.body.error?.message).toMatch(/Atualize a tela/u);
    expect((await send('GET')).body.data?.settings).toEqual(second.body.data?.settings);
    const replay = await send('PUT', body({ idempotencyKey: key('b'), blindClosing: false, expectedUpdatedAt: updatedAt }));
    expect([replay.status, replay.body.data?.replayed]).toEqual([200, true]);
    expect(replay.body.data?.settings).toEqual(second.body.data?.settings);
    expect(events.map((event) => event.action)).toEqual(['pos.settings.updated', 'pos.settings.updated']);
    // Linha já criada por outra gravação: quem manda expectedUpdatedAt nulo com outros valores → 409.
    expect((await send('PUT', body({ idempotencyKey: key('d'), offlineSalesEnabled: false, blindClosing: true }))).code).toBe('POS_SETTINGS_STALE');
  });

  it('formato da etiqueta validado: posições sobrepostas, fora do código de 12 dígitos ou tipo desconhecido → recusa; corpo estrito', async () => {
    const { send, events } = await appAs(OWNER);
    for (const scaleLabelFormat of [
      { kind: 'preco', codeStart: 1, codeLength: 6, valueStart: 6, valueLength: 5 },
      { kind: 'preco', codeStart: 0, codeLength: 5, valueStart: 7, valueLength: 5 },
      { kind: 'preco', codeStart: 1, codeLength: 5, valueStart: 8, valueLength: 5 },
      { kind: 'preco', codeStart: 1, codeLength: 0, valueStart: 7, valueLength: 5 },
    ]) {
      const response = await send('PUT', body({ scaleLabelFormat }));
      expect([response.status, response.code], JSON.stringify(scaleLabelFormat)).toEqual([422, 'POS_SETTINGS_INVALID']);
    }
    expect((await send('PUT', body({ scaleLabelFormat: { kind: 'volume', codeStart: 1, codeLength: 5, valueStart: 7, valueLength: 5 } }))).status).toBe(400);
    expect((await send('PUT', body({ cardFeePpm: { debito: 100 } }))).status).toBe(400);
    expect((await send('PUT', body({ idempotencyKey: 'curta' }))).status).toBe(400);
    expect(events).toEqual([]);
    const english = /\b(the|is|was|not|already|required|invalid)\b/iu;
    const invalid = await send('PUT', body({ scaleLabelFormat: { kind: 'preco', codeStart: 1, codeLength: 6, valueStart: 6, valueLength: 5 } }));
    expect(invalid.body.error?.message ?? '').not.toMatch(english);
  });
});
