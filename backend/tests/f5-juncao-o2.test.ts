import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ROUTE_ACCESS_FRAGMENTS } from '../api/src/access-control/route-inventory/index.js';
import { auditAreasFor, auditContentVisibility, restrictedAuditSummary } from '../api/src/audit-trail/audit-visibility.js';
import { loadEnv } from '../api/src/config/env.js';
import { PROVIDER_HEALTH_FACTORIES } from '../api/src/integrations/health/index.js';
import { ShiftError, ShiftService, inMemoryShiftBackend, translateShiftError } from '../api/src/pos/shifts/index.js';
import { TefService, TefSimulatorAdapter, inMemoryTefBackend, tefHealthEntry } from '../api/src/pos/tef/index.js';
import { TerminalError, TerminalService, inMemoryTerminalBackend, translateTerminalError } from '../api/src/pos/terminals/index.js';
import { operationsWorkerHealthEntry } from '../api/src/scheduler/operations-jobs.js';
import { reportsWorkerHealthEntry } from '../api/src/scheduler/reports-jobs.js';
import { startTefSimulator } from '../scripts/simuladores/tef-simulador.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';

/*
 * Junção da onda 2 da F5 (FIX-F5-O1, B2, D2, E2, D4 juntos), sem banco:
 *   - os quatro fragmentos de acesso (f5-estoque, f5-pdv-turno, f5-agenda, f5-pdv-tef) entram no fim de
 *     ROUTE_ACCESS_FRAGMENTS, na ordem B2, D2, E2, D4, e o app de teste (app.ts real) registra as rotas deles;
 *   - a trilha dos recursos novos cai na área certa (razão → estoque; cobrança no cartão → PDV; agenda já é área);
 *   - TEF: o ambiente (config/env.ts) lê TEF_PROVIDER com padrão `nenhum`, a saúde tem o cartão da maquininha, o
 *     simulador tem o script `simulador:tef` e os quatro exemplos de ambiente declaram as duas variáveis;
 *   - FIX-F5-O1 × D2: a recusa do banco de turno em terminal desativado e de desativar o "Caixa 1" legado vira 409 do
 *     domínio, em português (o caminho do Postgres está em f5-juncao-o2.integration.test.ts);
 *   - os downs da onda 2 recusam fora de transação explícita (mesma regra do FIX-F5-O1 nas ondas 0 e 1).
 */
const SCOPE = { tenantId: 'tenant-juncao-o2', companyId: 'company-juncao-o2' };
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (url: URL) => readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});

function access(grants: EffectiveAccess['grants']): EffectiveAccess {
  return { profileId: 'teste', profileName: 'Teste', isOwner: false, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

describe('junção F5 onda 2: inventário de acesso e rotas no app real', () => {
  it('os quatro fragmentos da onda 2 vêm logo antes dos da onda 3, na ordem B2, D2, E2, D4, com 6, 12, 13 e 7 rotas', () => {
    // Junção O9: as posições contam a partir do fim da onda 6 (f5-os-faturamento); os fragmentos das ondas seguintes vêm depois.
    const allNames = ROUTE_ACCESS_FRAGMENTS.map((fragment) => fragment.name);
    const names = allNames.slice(0, allNames.indexOf('f5-os-faturamento') + 1);
    // Junção O3: os 3 fragmentos da onda 3 entram no fim (conferidos em f5-juncao-o3.test.ts).
    // Junção O4/O5: depois deles, os 4 da onda 4 e os 4 da onda 5 (conferidos em f5-juncao-o4/o5.test.ts).
    expect(names.slice(-18, -14)).toEqual(['f5-estoque', 'f5-pdv-turno', 'f5-agenda', 'f5-pdv-tef']);
    const routes = (name: string) => Object.keys(ROUTE_ACCESS_FRAGMENTS.find((fragment) => fragment.name === name)!.routes).length;
    // FIX-O8: f5-agenda +2 (P-E6-a GET /api/appointments/professionals; P-E6-b POST /api/appointments/:id/opportunity) e
    // f5-pdv-tef +1 (P-D7-b GET /api/pos/v2/tef/shifts/:shiftId/summary).
    expect([routes('f5-estoque'), routes('f5-pdv-turno'), routes('f5-agenda'), routes('f5-pdv-tef')]).toEqual([6, 12, 13, 7]);
  });

  it('o app de teste (app.ts real) registra as rotas do razão v2, do turno, da agenda e da maquininha', async () => {
    const context = await buildTestApp();
    closers.push(() => context.close());
    for (const [method, url] of [
      ['GET', '/api/inventory/v2/balances'], ['POST', '/api/inventory/v2/movements/:id/reverse'], ['POST', '/api/inventory/v2/reconciliation'],
      ['POST', '/api/pos/v2/shifts'], ['GET', '/api/pos/v2/shifts/:id/closing-preview'], ['POST', '/api/pos/v2/shifts/:id/force-close'],
      ['GET', '/api/appointments/availability'], ['DELETE', '/api/appointments/time-off/:id'],
      ['GET', '/api/pos/v2/tef/connection'], ['POST', '/api/pos/v2/tef/transactions/:id/cancel'],
    ] as const) {
      expect(context.app.hasRoute({ method, url }), `${method} ${url}`).toBe(true);
    }
  });
});

describe('junção F5 onda 2: área da trilha dos recursos novos', () => {
  it('movimento e saldo do razão → estoque; cobrança no cartão → PDV; turno segue PDV; agenda já é área', () => {
    for (const resource of ['inventory_stock_movements', 'inventory_item_stock']) expect(auditAreasFor(resource), resource).toEqual(['inventory']);
    expect(auditAreasFor('pos_card_transactions')).toEqual(['pos']);
    expect(auditAreasFor('pos_shift_events')).toEqual(['pos']);
    expect(auditAreasFor('calendar')).toEqual(['calendar']);
    expect(restrictedAuditSummary('inventory_stock_movements', 'inventory.movement.create')).toBe('Registro de Estoque criado');
    expect(restrictedAuditSummary('pos_card_transactions', 'pos.tef.iniciada')).toBe('Registro de PDV alterado');
  });

  it('o conteúdo só sai para quem vê a área inteira (falha fechada para "só os seus" e para outra área)', () => {
    const inventory = auditContentVisibility('estoquista-1', access([{ resource: 'inventory', actions: ['view'], ownOnly: false }]));
    expect([inventory('inventory_stock_movements'), inventory('inventory_item_stock'), inventory('pos_card_transactions')]).toEqual([true, true, false]);
    const ownOnly = auditContentVisibility('caixa-1', access([{ resource: 'pos', actions: ['view'], ownOnly: true }]));
    expect(ownOnly('pos_card_transactions')).toBe(false);
    const pos = auditContentVisibility('gerente-1', access([{ resource: 'pos', actions: ['view'], ownOnly: false }]));
    expect([pos('pos_card_transactions'), pos('inventory_stock_movements')]).toEqual([true, false]);
  });
});

describe('junção F5 onda 2: maquininha (TEF) no ambiente, na saúde e nos exemplos', () => {
  it('sem declarar, a API sobe com TEF_PROVIDER=nenhum e o simulador em 127.0.0.1:4690', () => {
    const env = loadEnv(validEnv({}));
    expect([env.TEF_PROVIDER, env.TEF_SIMULATOR_URL]).toEqual(['nenhum', 'http://127.0.0.1:4690']);
  });

  it('o cartão da maquininha vem logo antes do cartão das rotinas de operações (junção O3; JUNCAO-F6-W4: depois dele só o das rotinas de relatórios)', () => {
    // FIX-F7-W2: por posição relativa; cartão novo no fim não quebra, cartão entre os três quebra.
    const at = PROVIDER_HEALTH_FACTORIES.indexOf(tefHealthEntry);
    expect(PROVIDER_HEALTH_FACTORIES.slice(at, at + 3)).toEqual([tefHealthEntry, operationsWorkerHealthEntry, reportsWorkerHealthEntry]);
    expect(PROVIDER_HEALTH_FACTORIES.filter((factory) => factory === tefHealthEntry)).toHaveLength(1);
  });

  it('o script do simulador e as duas variáveis nos quatro exemplos de ambiente (produção em nenhum)', () => {
    const scripts = (JSON.parse(read(new URL('../package.json', import.meta.url))) as { scripts: Record<string, string> }).scripts;
    expect(scripts['simulador:tef']).toBe('tsx scripts/simuladores/tef-simulador.ts');
    for (const name of ['.env.example', '.env.development.example', '.env.staging.example', '.env.production.example']) {
      const example = read(new URL(`../${name}`, import.meta.url));
      expect(example, name).toMatch(/^TEF_PROVIDER=nenhum$/mu);
      expect(example, name).toMatch(/^TEF_SIMULATOR_URL=http:\/\/127\.0\.0\.1:4690$/mu);
    }
  });
});

describe('junção F5 onda 2 (FIX-F5-O1 × D2): recusas do banco no terminal e no turno viram 409 do domínio', () => {
  it('turno em terminal desativado (gatilho da 000300) → POS_TERMINAL_INACTIVE (409, em português); o resto passa como veio', () => {
    const fromDatabase = { message: 'falha', cause: { code: '23514', message: 'POS_TERMINAL_INACTIVE', hint: 'DZ23_POS_TERMINAL_INACTIVE' } };
    const error = translateShiftError(fromDatabase);
    expect(error).toBeInstanceOf(ShiftError);
    expect(error).toMatchObject({ code: 'POS_TERMINAL_INACTIVE', statusCode: 409 });
    expect((error as ShiftError).message).toMatch(/terminal está desativado/u);
    const other = { code: '23514', message: 'POS_TERMINAL_BUSINESS_UNIT_MISMATCH', hint: 'DZ23_POS_TERMINAL_BUSINESS_UNIT_MISMATCH' };
    expect(translateShiftError(other)).toBe(other);
  });

  it('desativar o "Caixa 1" legado (gatilho da 000300) → POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN (409, em português)', () => {
    const error = translateTerminalError({ code: '23514', message: 'POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN', hint: 'DZ23_POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN' });
    expect(error).toBeInstanceOf(TerminalError);
    expect(error).toMatchObject({ code: 'POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN', statusCode: 409 });
    expect((error as TerminalError).message).toMatch(/Caixa 1 é usado pelo PDV antigo/u);
  });

  it('serviço em memória: o "Caixa 1" não é desativado (mudar o nome continua podendo); outro terminal é', async () => {
    const backend = inMemoryTerminalBackend();
    const legacy = backend.memory.seed(SCOPE, { name: 'Caixa 1', code: 'CAIXA-1' });
    const other = backend.memory.seed(SCOPE, { name: 'Caixa 2', code: 'CAIXA-2' });
    expect(legacy.isLegacyDefault).toBe(true);
    const service = new TerminalService(backend);
    const ctx = { scope: SCOPE, actorId: 'dono-1', audit: async () => undefined };
    await expect(service.update(ctx, legacy.id, { active: false })).rejects.toMatchObject({ code: 'POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN', statusCode: 409 });
    expect((await service.update(ctx, legacy.id, { name: 'Caixa da frente' })).active).toBe(true);
    expect((await service.update(ctx, other.id, { active: false })).active).toBe(false);
  });

  it('serviço em memória: o caminho antigo não abre turno no "Caixa 1" desativado', async () => {
    const backend = inMemoryShiftBackend();
    backend.memory.seedTerminal(SCOPE, { isLegacyDefault: true, active: false });
    const service = new ShiftService(backend);
    const ctx = { scope: { ...SCOPE, businessUnitIds: [] }, actorId: 'caixa-1', ownerOnly: false, foreignShift: 'forbidden' as const };
    await expect(service.legacyOpen(ctx, { businessUnitId: null, operator: 'Operadora SINTETICO', initialAmountCents: 0 }))
      .rejects.toMatchObject({ code: 'POS_TERMINAL_INACTIVE', statusCode: 409 });
  });
});

describe('junção F5 onda 2 (D4): corrida de duas conexões com a mesma chave na cobrança do cartão', () => {
  const TERMINAL = '61000000-0000-4000-8000-000000000001';
  const SHIFT = '62000000-0000-4000-8000-000000000001';

  async function fixture() {
    const simulator = await startTefSimulator();
    closers.push(() => simulator.close());
    const backend = inMemoryTefBackend();
    backend.memory.addTerminal(SCOPE, { id: TERMINAL, code: 'CAIXA-2', active: true });
    backend.memory.addShift(SCOPE, { id: SHIFT, terminalId: TERMINAL, createdBy: 'caixa-1' });
    const service = new TefService({ backend, provider: new TefSimulatorAdapter({ baseUrl: simulator.url, timeoutMs: 3_000 }) });
    const ctx = { scope: SCOPE, actorId: 'caixa-1', ownOnly: false, audit: async () => undefined };
    const input = { terminalId: TERMINAL, shiftId: SHIFT, cartRef: 'carrinho-juncao-o2', method: 'debito' as const, installments: 1, amountCents: 1_000 };
    return { backend, service, ctx, input };
  }

  it('23505 num índice único que não é o árbitro (chave composta da empresa) → devolve a cobrança do vencedor (replayed), nunca 500', async () => {
    const { backend, service, ctx, input } = await fixture();
    const key = 'chave-corrida-juncao-o2-0001';
    const winner = await service.start(ctx, input, key);
    // A segunda conexão esbarrou na chave composta antes do árbitro (ON CONFLICT (id)): o banco recusa com 23505.
    const race = { message: 'duplicate key value', cause: { code: '23505', constraint: 'pos_card_transactions_tenant_company_id_key' } };
    vi.spyOn(backend, 'transaction').mockRejectedValueOnce(race);
    const second = await service.start(ctx, input, key);
    expect(second).toMatchObject({ replayed: true, transaction: { id: winner.transaction.id } });
    // Outro corpo com a mesma chave continua 409; erro de infraestrutura sobe como veio.
    vi.spyOn(backend, 'transaction').mockRejectedValueOnce(race);
    await expect(service.start(ctx, { ...input, amountCents: 1_100 }, key)).rejects.toMatchObject({ code: 'POS_TEF_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    const outage = Object.assign(new Error('a conexão com o banco caiu'), { code: '57P01' });
    vi.spyOn(backend, 'transaction').mockRejectedValueOnce(outage);
    await expect(service.start(ctx, input, key)).rejects.toBe(outage);
  });
});

describe('junção F5 onda 2 (baixo da B1): OpenAPI dos depósitos com os erros de CADA operação', () => {
  type Responses = Record<string, { properties?: { error?: { properties?: { code?: { enum?: string[] } } } } } | undefined>;
  const document = JSON.parse(read(new URL('../docs/openapi/dz23-api-1.0.openapi.json', import.meta.url))) as {
    paths: Record<string, Record<string, { responses: Record<string, { content?: { 'application/json'?: { schema?: Responses[string] } } }> }>>;
  };
  const codes = (path: string, method: string, status: string) =>
    document.paths[path]?.[method]?.responses[status]?.content?.['application/json']?.schema?.properties?.error?.properties?.code?.enum ?? null;

  it('criar: sem 404; 409 só de criação (código, padrão, chave reusada, simultâneo); 422 com unidade', () => {
    expect(codes('/api/inventory/v2/locations', 'post', '404')).toBeNull();
    expect(codes('/api/inventory/v2/locations', 'post', '409')).toEqual([
      'INVENTORY_LOCATION_CODE_DUPLICATE', 'INVENTORY_LOCATION_DEFAULT_EXISTS', 'INVENTORY_LOCATION_IDEMPOTENCY_CONFLICT', 'INVENTORY_LOCATION_CONCURRENT_UPDATE',
    ]);
    expect(codes('/api/inventory/v2/locations', 'post', '422')).toEqual(['INVENTORY_LOCATION_INVALID', 'INVENTORY_LOCATION_BUSINESS_UNIT_NOT_FOUND']);
    expect(codes('/api/inventory/v2/locations', 'post', '400')).toEqual(['VALIDATION_ERROR']);
  });

  it('alterar: 404 do depósito; 409 só de alteração (sem chave reusada); 400 com "nada para alterar"', () => {
    expect(codes('/api/inventory/v2/locations/{id}', 'patch', '404')).toEqual(['INVENTORY_LOCATION_NOT_FOUND']);
    expect(codes('/api/inventory/v2/locations/{id}', 'patch', '409')).toEqual([
      'INVENTORY_LOCATION_DEFAULT_EXISTS', 'INVENTORY_LOCATION_DEFAULT_INACTIVE', 'INVENTORY_LOCATION_HAS_STOCK', 'INVENTORY_LOCATION_UNIT_LOCKED',
      'INVENTORY_LOCATION_KEY_IMMUTABLE', 'INVENTORY_LOCATION_CONCURRENT_UPDATE',
    ]);
    expect(codes('/api/inventory/v2/locations/{id}', 'patch', '400')).toEqual(['VALIDATION_ERROR', 'INVENTORY_LOCATION_PATCH_EMPTY']);
    expect(codes('/api/inventory/v2/locations/{id}', 'patch', '201')).toBeNull();
  });
});

describe('junção F5 onda 2: os downs da onda 2 recusam fora de transação explícita, antes de mudar qualquer coisa', () => {
  for (const [name, code] of [
    ['20261213000370_f5_razao_subtransacao.sql', 'DZ23_F5_RAZAO_SUBTRANSACAO_DOWN_NOT_IN_TRANSACTION'],
    ['20261213000380_f5_pdv_evento_estorno.sql', 'DZ23_F5_PDV_EVENTO_ESTORNO_DOWN_NOT_IN_TRANSACTION'],
    ['20261213000400_f5_agenda.sql', 'DZ23_F5_AGENDA_DOWN_NOT_IN_TRANSACTION'],
    ['20261213000450_f5_transacoes_cartao.sql', 'DZ23_F5_TEF_DOWN_NOT_IN_TRANSACTION'],
  ] as const) {
    it(name, () => {
      const down = read(new URL(`down/${name}`, scriptsDir));
      const code$ = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
      // FIX-F5-O2 (item 9): guarda sem relógio (marcador da transação antes, condição no primeiro DO).
      const guard = code$.indexOf(F5_DOWN_GUARD);
      expect(guard).toBeGreaterThan(0);
      expect(code$).not.toContain('transaction_timestamp');
      expect(code$.indexOf(F5_DOWN_MARKER)).toBeGreaterThan(-1);
      expect(code$.indexOf(F5_DOWN_MARKER)).toBeLessThan(guard);
      expect(code$.indexOf(`RAISE EXCEPTION '${code}'`)).toBeGreaterThan(guard);
      const firstChange = Math.min(...['ALTER TABLE', 'DROP ', 'CREATE OR REPLACE'].map((word) => code$.indexOf(word)).filter((index) => index >= 0));
      expect(guard).toBeLessThan(firstChange);
      // FIX-F5-O3 (B8): o papel é conferido ANTES da transação (quem não é migrador recebe a mensagem do papel).
      expect(code$.indexOf("CURRENT_USER <> 'dz23_migrator'")).toBeGreaterThan(-1);
      expect(code$.indexOf("CURRENT_USER <> 'dz23_migrator'")).toBeLessThan(guard);
    });
  }
});
