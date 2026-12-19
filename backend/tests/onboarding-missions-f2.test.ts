import { describe, expect, it } from 'vitest';

import {
  COMMON_MISSIONS,
  MISSION_AVAILABLE_FROM,
  MISSION_IDS,
  MISSION_MODULE,
  MISSION_SETS,
  MISSIONS_CURRENT_PHASE,
  missionSetFor,
} from '../shared/src/onboarding-missions.js';
import { computeMissions, emptyMissionFacts, missionModuleDisabled } from '../api/src/onboarding-missions/missions.service.js';

import type { MissionContext, MissionFacts } from '../api/src/onboarding-missions/missions.service.js';
import type { MissionId, MissionsResponse } from '../shared/src/onboarding-missions.js';

/*
 * F2-I1: missões no domínio novo (sem banco; os fatos de verdade — pessoa cliente, item do catálogo,
 * orçamento real x demonstração, módulo desligado — estão em onboarding-missions.integration.test.ts).
 *   - primeiro_orcamento (comércio, serviços, misto) e primeira_venda (os quatro ramos), availableFrom F2;
 *   - na F1 nenhuma das duas aparece (nada anunciado sem funcionar);
 *   - missão cujo módulo está desligado sai da lista e do total (dívida BAIXO da F1).
 */
const facts = (overrides: Partial<MissionFacts> = {}): MissionFacts => ({ ...emptyMissionFacts(), ...overrides });
const context = (overrides: Partial<MissionContext> = {}): MissionContext => ({ branch: 'comercio', facts: facts(), dismissed: [], ...overrides });
const ids = (response: MissionsResponse) => response.missions.map((mission) => mission.id);
const statusOf = (response: MissionsResponse, id: MissionId) => response.missions.find((mission) => mission.id === id)?.status;
const F1 = { phase: 'F1' as const };
const F2 = { phase: 'F2' as const };

describe('missões novas da F2 (F2-I1)', () => {
  it('F4-J1: a fase atual das missões é F4; as da F2 (orçamento e venda) e as do financeiro continuam valendo e entra a emissão de notas', () => {
    expect(MISSIONS_CURRENT_PHASE).toBe('F4');
    // Na virada da F4 (J1) o conjunto do ramo é o conjunto inteiro (com emissao_notas); na fase F2 as do financeiro ficam de fora.
    // F5-H3: as missões da F5 só entram na virada da F5 (J1); com a fase atual em F4 o conjunto é o de antes.
    expect(missionSetFor('comercio')).toEqual(MISSION_SETS.comercio.filter((id) => MISSION_AVAILABLE_FROM[id] !== 'F5'));
    expect(missionSetFor('comercio', 'F2')).toEqual(MISSION_SETS.comercio.filter((id) => ['F1', 'F2'].includes(MISSION_AVAILABLE_FROM[id])));
    expect(missionSetFor('industria')).toContain('primeira_venda');
  });

  it('ids e fases: primeiro_orcamento e primeira_venda valem a partir da F2; as nove da F1 continuam F1', () => {
    expect(MISSION_IDS).toContain('primeiro_orcamento');
    expect(MISSION_IDS).toContain('primeira_venda');
    expect(MISSION_AVAILABLE_FROM.primeiro_orcamento).toBe('F2');
    expect(MISSION_AVAILABLE_FROM.primeira_venda).toBe('F2');
    for (const id of MISSION_IDS.filter((item) => !['primeiro_orcamento', 'primeira_venda', 'conta_bancaria', 'extrato_importado', 'primeiras_conciliadas', 'primeira_cobranca', 'emissao_notas', 'primeiro_deposito', 'primeira_entrada_compra', 'primeiro_turno_caixa', 'primeira_os'].includes(item))) {
      expect(MISSION_AVAILABLE_FROM[id], id).toBe('F1');
    }
  });

  it('orçamento em comércio, serviços e misto; venda nos quatro ramos; nenhuma das duas sem ramo', () => {
    for (const branch of ['comercio', 'servicos', 'misto'] as const) expect(MISSION_SETS[branch], branch).toContain('primeiro_orcamento');
    expect(MISSION_SETS.industria).not.toContain('primeiro_orcamento');
    for (const branch of ['comercio', 'servicos', 'industria', 'misto'] as const) expect(MISSION_SETS[branch], branch).toContain('primeira_venda');
    expect(COMMON_MISSIONS).not.toContain('primeira_venda');
    expect(missionSetFor(undefined, 'F2')).toEqual([...COMMON_MISSIONS]);
  });

  it('na F1 nenhuma das duas aparece; na F2 aparecem', () => {
    expect(ids(computeMissions(context(), F1))).not.toContain('primeiro_orcamento');
    expect(ids(computeMissions(context(), F1))).not.toContain('primeira_venda');
    expect(ids(computeMissions(context(), F2))).toEqual(MISSION_SETS.comercio.filter((id) => ['F1', 'F2'].includes(MISSION_AVAILABLE_FROM[id])));
    expect(computeMissions(context(), F2)).toMatchObject({ done: 0, total: 8 });
    expect(ids(computeMissions(context({ branch: 'industria' }), F2))).toEqual([...COMMON_MISSIONS, 'primeiro_produto', 'primeira_compra', 'primeira_venda']);
  });

  it('orçamento real conclui primeiro_orcamento; venda real conclui primeira_venda', () => {
    const response = computeMissions(context({ branch: 'servicos', facts: facts({ hasQuote: true }) }), F2);
    expect(statusOf(response, 'primeiro_orcamento')).toBe('feita');
    expect(statusOf(response, 'primeira_venda')).toBe('a_fazer');
    const sold = computeMissions(context({ branch: 'industria', facts: facts({ hasSale: true }) }), F2);
    expect(statusOf(sold, 'primeira_venda')).toBe('feita');
    expect(sold).toMatchObject({ done: 1, total: 7 });
  });

  it('cada missão aponta um módulo do catálogo ou nenhum', () => {
    for (const id of MISSION_IDS) expect(Object.hasOwn(MISSION_MODULE, id), id).toBe(true);
    expect(MISSION_MODULE.empresa).toBeNull();
    expect(MISSION_MODULE.primeira_venda_caixa).toBe('pos');
    expect(MISSION_MODULE.primeiro_compromisso).toBe('calendar');
    expect(MISSION_MODULE.primeira_compra).toBe('purchases');
  });
});

describe('módulo desligado tira a missão do total (F2-I1)', () => {
  it('caixa desligado: comércio fica sem primeira_venda_caixa na lista e no total', () => {
    const response = computeMissions(context({ disabledModules: ['pos'] }));
    expect(ids(response)).not.toContain('primeira_venda_caixa');
    // F4-J1: comércio na F4 tem 13 (8 da F2 + 4 do financeiro + emissão de notas); sem o caixa, 12.
    expect(response).toMatchObject({ done: 0, total: 12 });
  });

  it('módulo desligado vale mesmo com a missão feita (sai da conta)', () => {
    const response = computeMissions(context({ branch: 'servicos', facts: facts({ hasCalendarEvent: true }), disabledModules: ['calendar'] }));
    expect(ids(response)).not.toContain('primeiro_compromisso');
    expect(response).toMatchObject({ done: 0, total: 12 });
  });

  it('dependência desligada desliga quem depende dela (estoque desligado → compras fora)', () => {
    expect(missionModuleDisabled('primeira_compra', new Set(['inventory']))).toBe(true);
    expect(missionModuleDisabled('primeira_compra', new Set(['calendar']))).toBe(false);
    const response = computeMissions(context({ branch: 'industria', disabledModules: ['inventory'] }));
    expect(ids(response)).not.toContain('primeira_compra');
  });

  it('módulo essencial (clientes, produtos, WhatsApp) nunca tira a missão, mesmo com estado salvo desligado', () => {
    const response = computeMissions(context({ disabledModules: ['contacts', 'products', 'whatsapp', 'crm'] }), F2);
    for (const id of ['primeiro_cliente', 'primeiro_produto', 'whatsapp', 'primeiro_orcamento', 'primeira_venda'] as const) {
      expect(ids(response), id).toContain(id);
    }
  });

  it('missão sem módulo (empresa, equipe) nunca sai; nada desligado = lista inteira', () => {
    expect(missionModuleDisabled('empresa', new Set(['pos', 'calendar']))).toBe(false);
    expect(computeMissions(context({ disabledModules: [] }))).toMatchObject({ total: 13 });
  });
});
