import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

import type { SQL } from 'drizzle-orm';

import {
  COMMON_MISSIONS, MISSION_AVAILABLE_FROM, MISSION_IDS, MISSION_MODULE, MISSION_SETS, MISSIONS_CURRENT_PHASE, missionSetFor,
} from '../shared/src/onboarding-missions.js';
import { emptyMissionFacts } from '../api/src/onboarding-missions/missions.service.js';
import { computeOwnerMissions as computeMissions } from './helpers/owner-missions.js';
import { PostgresMissionsRepository } from '../api/src/onboarding-missions/missions.repository.js';

import type { DatabaseService } from '../api/src/database/index.js';
import type { MissionContext } from '../api/src/onboarding-missions/missions.service.js';

/*
 * F5-H3 (REQ-F5-110): as quatro missões da F5 — "Cadastre o primeiro depósito e o saldo inicial", "Faça a primeira entrada de compra",
 * "Abra o primeiro turno do caixa" e "Abra a primeira OS" —, por ramo, valendo só a partir da F5 (nada anunciado sem funcionar), com o
 * fato de cada uma calculado no servidor. A consulta no Postgres real está em f5-h3.integration.test.ts. Dados SINTETICOS.
 */
const F5_MISSIONS = ['primeiro_deposito', 'primeira_entrada_compra', 'primeiro_turno_caixa', 'primeira_os'] as const;
const F5_SET: ReadonlySet<string> = new Set(F5_MISSIONS);
const BRANCHES = ['comercio', 'servicos', 'industria', 'misto'] as const;
const context = (overrides: Partial<MissionContext> = {}): MissionContext => ({ branch: 'comercio', facts: emptyMissionFacts(), dismissed: [], ...overrides });

describe('F5-H3: missões da F5 (ids, ramo, fase, módulo)', () => {
  it('as quatro existem, valem a partir da F5 e continuam valendo na fase atual do produto (F6, virada da F6-J1)', () => {
    for (const id of F5_MISSIONS) {
      expect(MISSION_IDS, id).toContain(id);
      expect(MISSION_AVAILABLE_FROM[id], id).toBe('F5');
      expect(Object.hasOwn(MISSION_MODULE, id), id).toBe(true);
      expect(COMMON_MISSIONS, id).not.toContain(id);
    }
    expect(MISSIONS_CURRENT_PHASE).toBe('F6');
  });

  it('o módulo de cada uma é o que se pode desligar (estoque, compras, caixa); a OS não tem módulo desligável', () => {
    expect(MISSION_MODULE.primeiro_deposito).toBe('inventory');
    expect(MISSION_MODULE.primeira_entrada_compra).toBe('purchases');
    expect(MISSION_MODULE.primeiro_turno_caixa).toBe('pos');
    expect(MISSION_MODULE.primeira_os).toBeNull();
  });

  it('cada ramo recebe só as missões que ele usa (DEC-63): comércio e indústria sem OS; serviços só a OS; misto todas', () => {
    expect(MISSION_SETS.comercio.filter((id) => F5_SET.has(id))).toEqual(['primeiro_deposito', 'primeira_entrada_compra', 'primeiro_turno_caixa']);
    expect(MISSION_SETS.industria.filter((id) => F5_SET.has(id))).toEqual(['primeiro_deposito', 'primeira_entrada_compra']);
    expect(MISSION_SETS.servicos.filter((id) => F5_SET.has(id))).toEqual(['primeira_os']);
    expect(MISSION_SETS.misto.filter((id) => F5_SET.has(id))).toEqual([...F5_MISSIONS]);
  });

  it('nada anunciado sem funcionar: na F4 nenhuma aparece; na F5 aparece só a do ramo, e o financeiro e a nota seguem no fim', () => {
    for (const branch of BRANCHES) {
      expect(missionSetFor(branch, 'F4').filter((id) => F5_SET.has(id)), branch).toEqual([]);
      const f5 = missionSetFor(branch, 'F5');
      expect(f5.filter((id) => F5_SET.has(id)), branch).toEqual(MISSION_SETS[branch].filter((id) => F5_SET.has(id)));
      expect(f5.at(-1), branch).toBe('emissao_notas');
    }
    expect(missionSetFor(undefined, 'F5').filter((id) => F5_SET.has(id))).toEqual([]);
  });

  it('comércio e indústria não ganham missão de OS; serviços não ganha missão de caixa nem de compra', () => {
    expect(MISSION_SETS.comercio).not.toContain('primeira_os');
    expect(MISSION_SETS.industria).not.toContain('primeira_os');
    expect(MISSION_SETS.industria).not.toContain('primeiro_turno_caixa');
    for (const id of ['primeiro_deposito', 'primeira_entrada_compra', 'primeiro_turno_caixa'] as const) expect(MISSION_SETS.servicos).not.toContain(id);
  });
});

describe('F5-H3: progresso das missões da F5 (fato calculado no servidor)', () => {
  it('cada fato conclui a sua missão e só ela', () => {
    const facts = emptyMissionFacts();
    expect(facts).toMatchObject({ hasStockSetup: false, hasPurchaseEntry: false, hasShift: false, hasServiceOrder: false });
    const status = (overrides: Partial<typeof facts>, id: string) => computeMissions(context({ branch: 'misto', facts: { ...facts, ...overrides } }), { phase: 'F5' })
      .missions.find((mission) => mission.id === id)?.status;
    expect(status({}, 'primeiro_deposito')).toBe('a_fazer');
    expect(status({ hasStockSetup: true }, 'primeiro_deposito')).toBe('feita');
    expect(status({ hasStockSetup: true }, 'primeira_entrada_compra')).toBe('a_fazer');
    expect(status({ hasPurchaseEntry: true }, 'primeira_entrada_compra')).toBe('feita');
    expect(status({ hasShift: true }, 'primeiro_turno_caixa')).toBe('feita');
    expect(status({ hasServiceOrder: true }, 'primeira_os')).toBe('feita');
    expect(status({ hasServiceOrder: true }, 'primeiro_turno_caixa')).toBe('a_fazer');
  });

  it('missão de módulo desligado sai da lista e do total (estoque, compras, caixa); a de OS fica', () => {
    const off = computeMissions(context({ branch: 'misto', disabledModules: ['inventory', 'pos'] }), { phase: 'F5' });
    const ids = off.missions.map((mission) => mission.id);
    expect(ids).not.toContain('primeiro_deposito');
    expect(ids).not.toContain('primeira_entrada_compra'); // compras depende de estoque
    expect(ids).not.toContain('primeiro_turno_caixa');
    expect(ids).toContain('primeira_os');
  });

  it('a dispensada sai do total, a feita não some, e a ordem das antigas não muda', () => {
    const before = computeMissions(context({ branch: 'servicos' }), { phase: 'F4' });
    const after = computeMissions(context({ branch: 'servicos', dismissed: ['primeira_os'] }), { phase: 'F5' });
    expect(after.missions.find((mission) => mission.id === 'primeira_os')?.status).toBe('dispensada');
    expect(after.total).toBe(before.total);
    const done = computeMissions(context({ branch: 'servicos', dismissed: ['primeira_os'], facts: { ...emptyMissionFacts(), hasServiceOrder: true } }), { phase: 'F5' });
    expect(done.missions.find((mission) => mission.id === 'primeira_os')?.status).toBe('feita');
  });
});

describe('F5-H3: consulta dos fatos (texto SQL)', () => {
  async function loadSql(rowOverrides: Record<string, unknown> = {}) {
    const seen: unknown[] = [];
    const database = {
      withTenantScope: async (_scope: unknown, work: (tx: { execute: (query: unknown) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) => work({
        execute: async (query: unknown) => { seen.push(query); return { rows: [{ business_branch: 'misto', branch_confirmed: true, dismissed: [], disabled_modules: [], ...rowOverrides }] }; },
      }),
    } as unknown as DatabaseService;
    const loaded = await new PostgresMissionsRepository(database).loadContext({ tenantId: 't1', companyId: 'c1', businessUnitIds: [] });
    return { loaded, text: new PgDialect().sqlToQuery(seen[0] as SQL).sql };
  }

  it('lê o saldo (depósito com saldo ou saldo inicial), o recebimento confirmado, o turno e a OS — sempre filtrando pela empresa', async () => {
    const { loaded, text } = await loadSql({ has_stock_setup: true, has_purchase_entry: true, has_shift: true, has_service_order: true });
    expect(loaded.facts).toMatchObject({ hasStockSetup: true, hasPurchaseEntry: true, hasShift: true, hasServiceOrder: true });
    for (const table of ['public.inventory_location_balances', 'public.inventory_stock_movements', 'public.purchase_receipts', 'public.pos_cash_registers', 'public.service_orders']) {
      expect(text, table).toContain(table);
    }
    expect(text).toContain('AS has_stock_setup');
    expect(text).toContain("'opening_balance'");
    expect(text).toMatch(/purchase_receipts[\s\S]{0,200}status = 'confirmado'/u);
    expect(text).toMatch(/pos_cash_registers[\s\S]{0,260}deleted_at IS NULL/u);
  });

  it('resposta sem os fatos novos (servidor velho) vira falso, nunca verdadeiro', async () => {
    const { loaded } = await loadSql();
    expect(loaded.facts).toMatchObject({ hasStockSetup: false, hasPurchaseEntry: false, hasShift: false, hasServiceOrder: false });
  });
});
