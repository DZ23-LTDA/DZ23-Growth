import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import {
  ACCESS_RESOURCES,
  PRESET_PROFILE_KEYS,
  type AccessResource,
  type EffectiveAccess,
  type PresetProfileKey,
} from '../shared/src/access-control.js';
import { CHANGED_IN_FIX_PEND_89, presetGrantRowsBeforeFixPend89 } from './helpers/access-matrix-history.js';

/*
 * F6-A1: significado das ações de `reports` e presets dos relatórios (plano F6, tarefa A1; decisão 14; PEND-95 aceita
 * pelo coordenador: financeiro e contador criam os PRÓPRIOS relatórios; só dono e administrador compartilham com a
 * empresa e autorizam envio agendado).
 *   view    — abrir a biblioteca e o que foi compartilhado (cada relatório ainda exige o acesso da fonte), salvar visão
 *             privada, exportar o que vê, ver as próprias exportações e os envios de que é destinatário;
 *   create  — relatório personalizado, visão e pedido de envio agendado (nasce "aguardando autorização");
 *   edit    — editar o que criou (ownOnly) ou qualquer um (sem ownOnly); compartilhar com a empresa = edit SEM ownOnly;
 *   delete  — arquivar (nunca apagar linha);
 *   approve — autorizar envio agendado, pausar/retomar envio de outro, ver todos os agendamentos.
 *   ownOnly — só as próprias definições, visões, exportações e agendamentos.
 * A matriz esperada está escrita aqui, à mão (é a especificação, não uma cópia do código). Os dados de comparação com a
 * F5 vêm do SQL imutável da 20261213001300 (MATRIZ_F5_SINTETICO), não do código atual.
 */
const ALL = ['view', 'create', 'edit', 'delete', 'approve'];
const PROPRIOS = ['view', 'create', 'edit', 'delete'];

const EXPECTED_REPORTS: Readonly<Record<PresetProfileKey, { actions: string[]; ownOnly: boolean } | undefined>> = {
  dono: { actions: ALL, ownOnly: false },
  administrador: { actions: ALL, ownOnly: false },
  financeiro: { actions: PROPRIOS, ownOnly: true },
  vendedor: undefined,
  comprador: undefined,
  atendente: undefined,
  contador: { actions: PROPRIOS, ownOnly: true },
  somente_leitura: { actions: ['view'], ownOnly: false },
  operador_caixa: undefined,
  tecnico: undefined,
  estoquista: undefined,
};

type Row = { key: string; resource: string; actions: string[]; ownOnly: boolean };

/** Matriz inteira como a 20261213001300 (último provisionamento da F5) gravou — fixture SINTETICO lida do SQL imutável. */
function matrizF5Sintetico(): Row[] {
  const sql = readFileSync(new URL('../api/src/database/migration/scripts/20261213001300_f5_catalogo_caixa_tecnico.sql', import.meta.url), 'utf8')
    .replace(/\r\n/gu, '\n');
  const start = sql.indexOf('CREATE OR REPLACE FUNCTION');
  const fn = sql.slice(start, sql.indexOf('$provision$;', start));
  const values = fn.slice(fn.indexOf('JOIN (VALUES'), fn.indexOf(') AS preset_grant('));
  return [...values.matchAll(/\('(\w+)', '(\w+)', ARRAY\[([^\]]*)\]::text\[\], (true|false)\)/gu)]
    .map((match) => ({
      key: match[1]!,
      resource: match[2]!,
      actions: [...match[3]!.matchAll(/'([^']*)'/gu)].map((item) => item[1]!),
      ownOnly: match[4] === 'true',
    }));
}
const MATRIZ_F5_SINTETICO = matrizF5Sintetico();

function currentRows(): Row[] {
  return PRESET_PROFILE_KEYS.flatMap((key) => PRESET_PROFILES[key].grants
    .map((grant) => ({ key, resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })));
}

function grant(key: PresetProfileKey, resource: AccessResource) {
  return PRESET_PROFILES[key].grants.find((item) => item.resource === resource);
}

/** Acesso efetivo de um perfil pronto (sem escopo de conta/centro de custo), como o /me devolveria. */
function accessOf(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}:SINTETICO`,
    profileName: profile.name,
    isOwner: profile.isOwner,
    grants: profile.grants.map((item) => ({ resource: item.resource, actions: [...item.actions], ownOnly: item.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const ATOR = 'usuario-sintetico-a1';
const OUTRO = 'outro-usuario-sintetico-a1';

/** Regra da A1: compartilhar com a empresa exige `reports.edit` SEM ownOnly (o dono sempre pode). */
function podeCompartilhar(access: EffectiveAccess): boolean {
  if (access.isOwner) return true;
  return access.grants.some((item) => item.resource === 'reports' && item.actions.includes('edit') && item.ownOnly !== true);
}

describe('F6-A1: acesso dos relatórios — significado das ações e presets', () => {
  it('sem recurso novo: reports continua em ACCESS_RESOURCES, na mesma posição (32 recursos)', () => {
    expect(ACCESS_RESOURCES).toHaveLength(32);
    expect(ACCESS_RESOURCES.indexOf('reports')).toBe(10);
    expect(PRESET_PROFILE_KEYS).toHaveLength(11);
  });

  it.each(PRESET_PROFILE_KEYS)('perfil pronto "%s": concessão de reports exatamente a do plano', (key) => {
    const found = grant(key, 'reports');
    const expected = EXPECTED_REPORTS[key];
    expect(found ? { actions: [...found.actions], ownOnly: found.ownOnly } : undefined).toEqual(expected);
  });

  it('financeiro cria relatório próprio e não compartilha', () => {
    expect(grant('financeiro', 'reports')).toEqual({ resource: 'reports', actions: PROPRIOS, ownOnly: true });
    expect(grant('financeiro', 'reports')?.actions).not.toContain('approve');
    const access = accessOf('financeiro');
    expect(decideAccess(ATOR, access, { resource: 'reports', action: 'create' })).toEqual({ allowed: true });
    expect(decideAccess(ATOR, access, { resource: 'reports', action: 'edit', record: { ownerId: ATOR } })).toEqual({ allowed: true });
    expect(decideAccess(ATOR, access, { resource: 'reports', action: 'edit', record: { ownerId: OUTRO } }))
      .toEqual({ allowed: false, code: 'ACCESS_OWN_ONLY' });
    expect(decideAccess(ATOR, access, { resource: 'reports', action: 'delete', record: { ownerId: OUTRO } }))
      .toEqual({ allowed: false, code: 'ACCESS_OWN_ONLY' });
    expect(decideAccess(ATOR, access, { resource: 'reports', action: 'approve' })).toEqual({ allowed: false, code: 'ACCESS_ACTION_DENIED' });
    expect(podeCompartilhar(access)).toBe(false);
  });

  it('contador cria relatório próprio e não autoriza envio', () => {
    expect(grant('contador', 'reports')).toEqual({ resource: 'reports', actions: PROPRIOS, ownOnly: true });
    const access = accessOf('contador');
    expect(decideAccess(ATOR, access, { resource: 'reports', action: 'create' })).toEqual({ allowed: true });
    expect(decideAccess(ATOR, access, { resource: 'reports', action: 'approve' })).toEqual({ allowed: false, code: 'ACCESS_ACTION_DENIED' });
    expect(decideAccess(ATOR, access, { resource: 'reports', action: 'edit', record: { ownerId: OUTRO } }))
      .toEqual({ allowed: false, code: 'ACCESS_OWN_ONLY' });
    expect(podeCompartilhar(access)).toBe(false);
  });

  it('dono e administrador autorizam envio e compartilham', () => {
    for (const key of ['dono', 'administrador'] as const) {
      expect(grant(key, 'reports'), key).toEqual({ resource: 'reports', actions: ALL, ownOnly: false });
      const access = accessOf(key);
      expect(decideAccess(ATOR, access, { resource: 'reports', action: 'approve' }), key).toEqual({ allowed: true });
      expect(decideAccess(ATOR, access, { resource: 'reports', action: 'edit', record: { ownerId: OUTRO } }), key).toEqual({ allowed: true });
      expect(podeCompartilhar(access), key).toBe(true);
    }
  });

  it('vendedor, comprador, estoquista, caixa, técnico e atendente continuam sem reports', () => {
    for (const key of ['vendedor', 'comprador', 'estoquista', 'operador_caixa', 'tecnico', 'atendente'] as const) {
      expect(grant(key, 'reports'), key).toBeUndefined();
      expect(MATRIZ_F5_SINTETICO.some((row) => row.key === key && row.resource === 'reports'), key).toBe(false);
      expect(decideAccess(ATOR, accessOf(key), { resource: 'reports', action: 'view' }), key)
        .toEqual({ allowed: false, code: 'ACCESS_ACTION_DENIED' });
    }
  });

  it('somente leitura continua só vendo (sem salvar relatório, sem compartilhar)', () => {
    expect(grant('somente_leitura', 'reports')).toEqual({ resource: 'reports', actions: ['view'], ownOnly: false });
    expect(podeCompartilhar(accessOf('somente_leitura'))).toBe(false);
  });

  it('financeiro e contador continuam abrindo a biblioteca e a DRE (decisão sem registro não depende de "só os seus")', () => {
    for (const key of ['financeiro', 'contador'] as const) {
      const access = accessOf(key);
      // GET /api/finance/dre exige reports.view + finance_receivables.view + finance_payables.view, sem registro.
      for (const resource of ['reports', 'finance_receivables', 'finance_payables'] as const) {
        expect(decideAccess(ATOR, access, { resource, action: 'view' }), `${key}.${resource}`).toEqual({ allowed: true });
      }
    }
  });

  it('nenhum preset perdeu ação em relação à 20261213001300 (fixture SINTETICO do SQL da F5)', () => {
    expect(MATRIZ_F5_SINTETICO.length).toBeGreaterThan(150);
    const now = currentRows();
    const removed: string[] = [];
    const restricted: string[] = [];
    for (const old of MATRIZ_F5_SINTETICO) {
      const current = now.find((row) => row.key === old.key && row.resource === old.resource);
      for (const action of old.actions) if (!current?.actions.includes(action)) removed.push(`${old.key}.${old.resource}.${action}`);
      if (current && !old.ownOnly && current.ownOnly) restricted.push(`${old.key}.${old.resource}`);
    }
    expect(removed).toEqual([]);
    // Única mudança restritiva: financeiro e contador ganham create/edit/delete "só os seus" em reports. Não perdem ação;
    // o "só os seus" vale para as próprias definições, visões, exportações e agendamentos (a biblioteca e a DRE não são
    // registro com dono e continuam abertas — teste acima).
    expect(restricted).toEqual(['financeiro.reports', 'contador.reports']);
  });

  it('fora de reports de financeiro e contador, a matriz é exatamente a da 20261213001300 (mesma ordem, mesmas contagens)', () => {
    const changed = (row: Row) => row.resource === 'reports' && (row.key === 'financeiro' || row.key === 'contador');
    // FIX-PEND-89 (20261222000300, depois desta): a matriz como a F6-A1 deixou é a atual sem o Editar das OS do atendente.
    const now: Row[] = presetGrantRowsBeforeFixPend89(ACCESS_RESOURCES);
    const fixed = (row: Row) => CHANGED_IN_FIX_PEND_89.some((change) => change.key === row.key && change.resource === row.resource);
    expect(currentRows().filter((row) => !fixed(row))).toEqual(now.filter((row) => !fixed(row)));
    expect(now.map((row) => `${row.key}.${row.resource}`)).toEqual(MATRIZ_F5_SINTETICO.map((row) => `${row.key}.${row.resource}`));
    expect(now.filter((row) => !changed(row))).toEqual(MATRIZ_F5_SINTETICO.filter((row) => !changed(row)));
    expect(now.filter(changed)).toEqual([
      { key: 'financeiro', resource: 'reports', actions: PROPRIOS, ownOnly: true },
      { key: 'contador', resource: 'reports', actions: PROPRIOS, ownOnly: true },
    ]);
    expect(MATRIZ_F5_SINTETICO.filter(changed)).toEqual([
      { key: 'financeiro', resource: 'reports', actions: ['view'], ownOnly: false },
      { key: 'contador', resource: 'reports', actions: ['view'], ownOnly: false },
    ]);
  });
});
