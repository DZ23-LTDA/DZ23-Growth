import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { accessDeniedMessage } from '../api/src/access-control/require-access.js';
import { restrictedAuditSummary } from '../api/src/audit-trail/audit-visibility.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ACCESS_RESOURCES, PRESET_PROFILE_KEYS, type AccessResource, type PresetProfileKey } from '../shared/src/access-control.js';
import {
  ADDED_IN_F5A1,
  CHANGED_IN_F5A1,
  F4_ACCESS_RESOURCES,
  F5_ACCESS_RESOURCES,
  F5_PRESET_PROFILE_KEYS,
  PRE_F5_ACCESS_RESOURCES,
  PRE_F5_PRESET_PROFILE_KEYS,
  presetGrantRowsBeforeF5,
  presetGrantRowsBeforeF6,
} from './helpers/access-matrix-history.js';

/*
 * F5-A1: recurso de ordens de serviço, significado das ações da F5 e os presets novos (plano F5, tarefa A1).
 * A matriz esperada está escrita aqui, à mão, de propósito: é a especificação, não uma cópia do código.
 *   purchases — view cotações, pedidos, recebimentos; create cria cotação, pedido, recebimento e entrada por XML;
 *     edit muda rascunho e registra conferência; delete cancela pedido/recebimento em rascunho; approve aprova
 *     pedido (alçada), aceita divergência de conferência e devolve compra.
 *   inventory — view saldos, movimentos, lotes, indicadores; create movimento manual, transferência, reserva
 *     manual, ordem de produção; edit depósitos, lotes, ficha técnica, mínimo/máximo, contagem; delete cancela
 *     reserva e produção em rascunho; approve aprova inventário (ajuste) e libera bloqueio.
 *   pos — view caixa e vendas; create vende, abre turno, sangria/suprimento; edit fecha turno; delete cancela
 *     venda; approve reabre turno, aceita divergência, força fechamento com pendência offline, configura
 *     terminais e liga a venda offline. ownOnly = vendas e turnos do próprio operador.
 *   calendar — agendamentos; ownOnly = os do próprio profissional.
 *   service_orders — view; create abre OS; edit executa (checklist, fotos, apontamento, peças, aceite);
 *     delete cancela; approve fatura. ownOnly = OS em que a pessoa é o técnico ou o vendedor.
 */
const ALL = ['view', 'create', 'edit', 'delete', 'approve'];
const F5_AREA = ['purchases', 'inventory', 'pos', 'calendar', 'service_orders'] as const;

type Expected = Partial<Record<AccessResource, { actions: string[]; ownOnly?: boolean }>>;

const allF5: Expected = {
  purchases: { actions: ALL },
  inventory: { actions: ALL },
  pos: { actions: ALL },
  calendar: { actions: ALL },
  service_orders: { actions: ALL },
};

const EXPECTED_F5: Readonly<Record<PresetProfileKey, Expected>> = {
  dono: allF5,
  administrador: allF5,
  financeiro: {
    purchases: { actions: ['view', 'approve'] },
    inventory: { actions: ['view'] },
    pos: { actions: ['view'] },
    service_orders: { actions: ['view', 'approve'] },
  },
  vendedor: {
    // R-F5-06 (coordenador): fecha o próprio turno (edit), como o operador de caixa; sem cancelar venda nem reabrir.
    pos: { actions: ['view', 'create', 'edit'], ownOnly: true },
    service_orders: { actions: ['view', 'create'], ownOnly: true },
    // R-F5-05 (coordenador): edita só os próprios agendamentos (não perde o Editar da F4).
    calendar: { actions: ['view', 'create', 'edit'], ownOnly: true },
    inventory: { actions: ['view'] },
  },
  comprador: {
    purchases: { actions: ['view', 'create', 'edit', 'delete'] },
    // R-F5-05: mantém o Editar da F4 (mínimo/máximo, depósito, lote); sem aprovar inventário.
    inventory: { actions: ['view', 'create', 'edit'] },
  },
  atendente: {
    // R-F5-05 (coordenador): remarca e cancela horário como na F4.
    calendar: { actions: ['view', 'create', 'edit'] },
    // FIX-PEND-89 (decisão da dona, 22/12/2026; migração 20261222000300): Editar as OS para AGENDAR (agendar exige editar a OS
    // e criar na agenda). Na F5-A1 era só ver (CHANGED_IN_FIX_PEND_89 no histórico).
    service_orders: { actions: ['view', 'edit'] },
  },
  contador: {
    purchases: { actions: ['view'] },
    inventory: { actions: ['view'] },
    pos: { actions: ['view'] },
    service_orders: { actions: ['view'] },
  },
  somente_leitura: {
    purchases: { actions: ['view'] },
    inventory: { actions: ['view'] },
    pos: { actions: ['view'] },
    calendar: { actions: ['view'] },
    service_orders: { actions: ['view'] },
  },
  operador_caixa: {
    pos: { actions: ['view', 'create', 'edit'], ownOnly: true },
    inventory: { actions: ['view'] },
  },
  tecnico: {
    service_orders: { actions: ['view', 'edit'], ownOnly: true },
    calendar: { actions: ['view', 'edit'], ownOnly: true },
    inventory: { actions: ['view'] },
  },
  estoquista: {
    inventory: { actions: ['view', 'create', 'edit'] },
    purchases: { actions: ['view', 'create', 'edit'] },
  },
};

/**
 * Presets novos: o quadro inteiro (nenhum recurso fora da F5, além do que o plano lista). F5-J2-FIX: operador de caixa,
 * técnico e estoquista veem o catálogo (products só ver) — o leitor do Caixa, o serviço de mão de obra da OS e o nome do
 * produto na contagem e na conferência do recebimento dependem dele.
 */
const EXPECTED_NEW_PRESETS: Readonly<Record<'operador_caixa' | 'tecnico' | 'estoquista', { name: string; grants: Expected }>> = {
  operador_caixa: { name: 'Operador de caixa', grants: { ...EXPECTED_F5.operador_caixa, products: { actions: ['view'] } } },
  tecnico: { name: 'Técnico', grants: { ...EXPECTED_F5.tecnico, products: { actions: ['view'] } } },
  estoquista: { name: 'Estoquista', grants: { ...EXPECTED_F5.estoquista, products: { actions: ['view'] } } },
};

function grantsIn(key: PresetProfileKey, resources: readonly string[]): Expected {
  const found: Expected = {};
  for (const grant of PRESET_PROFILES[key].grants) {
    if (!resources.includes(grant.resource)) continue;
    found[grant.resource] = grant.ownOnly ? { actions: [...grant.actions], ownOnly: true } : { actions: [...grant.actions] };
  }
  return found;
}

function grant(key: PresetProfileKey, resource: AccessResource) {
  return PRESET_PROFILES[key].grants.find((item) => item.resource === resource);
}

describe('F5-A1: ordens de serviço e presets de caixa, técnico e estoquista', () => {
  it('ACCESS_RESOURCES ganha service_orders no fim, depois dos da F4, na ordem estável', () => {
    expect([...F5_ACCESS_RESOURCES]).toEqual(['service_orders']);
    expect(ACCESS_RESOURCES.at(-1)).toBe('service_orders');
    expect(ACCESS_RESOURCES.slice(-3, -1)).toEqual([...F4_ACCESS_RESOURCES]);
    expect(ACCESS_RESOURCES).toHaveLength(32);
    expect(new Set(ACCESS_RESOURCES).size).toBe(ACCESS_RESOURCES.length);
    expect([...PRE_F5_ACCESS_RESOURCES]).toEqual(ACCESS_RESOURCES.slice(0, 31));
  });

  it('PRESET_PROFILE_KEYS ganha operador_caixa, tecnico e estoquista no fim (os 8 anteriores na mesma ordem)', () => {
    expect([...F5_PRESET_PROFILE_KEYS]).toEqual(['operador_caixa', 'tecnico', 'estoquista']);
    expect([...PRESET_PROFILE_KEYS]).toEqual([
      'dono', 'administrador', 'financeiro', 'vendedor', 'comprador', 'atendente', 'contador', 'somente_leitura',
      'operador_caixa', 'tecnico', 'estoquista',
    ]);
    expect([...PRE_F5_PRESET_PROFILE_KEYS]).toEqual(PRESET_PROFILE_KEYS.slice(0, 8));
    expect(Object.keys(PRESET_PROFILES)).toEqual([...PRESET_PROFILE_KEYS]);
  });

  it.each(PRESET_PROFILE_KEYS)('perfil pronto "%s": quadro da F5 (compras, estoque, caixa, agenda, OS) exatamente o do plano', (key) => {
    expect(grantsIn(key, F5_AREA)).toEqual(EXPECTED_F5[key]);
  });

  it.each(Object.entries(EXPECTED_NEW_PRESETS))('preset novo "%s": nome e quadro inteiro, sem nada fora do plano e sem ser dono', (key, expected) => {
    const profile = PRESET_PROFILES[key as PresetProfileKey];
    expect(profile.name).toBe(expected.name);
    expect(profile.isOwner).toBe(false);
    expect(grantsIn(key as PresetProfileKey, ACCESS_RESOURCES)).toEqual(expected.grants);
  });

  it('dono e administrador têm todas as ações em service_orders', () => {
    for (const key of ['dono', 'administrador'] as const) {
      expect(grant(key, 'service_orders'), key).toEqual({ resource: 'service_orders', actions: ALL, ownOnly: false });
    }
  });

  it('comprador cria pedido e não aprova', () => {
    const purchases = grant('comprador', 'purchases');
    expect(purchases?.actions).toEqual(['view', 'create', 'edit', 'delete']);
    expect(purchases?.actions).not.toContain('approve');
    expect(purchases?.ownOnly).toBe(false);
    // R-F5-05: edita o estoque (como na F4), mas não aprova inventário.
    expect(grant('comprador', 'inventory')?.actions).toEqual(['view', 'create', 'edit']);
    expect(grant('comprador', 'suppliers')?.actions).toEqual(['view', 'create', 'edit']);
  });

  it('técnico vê e executa só as próprias OS', () => {
    const orders = grant('tecnico', 'service_orders');
    expect(orders?.ownOnly).toBe(true);
    expect(orders?.actions).toEqual(['view', 'edit']);
    expect(orders?.actions).not.toContain('approve');
    expect(orders?.actions).not.toContain('create');
    expect(grant('tecnico', 'calendar')).toEqual({ resource: 'calendar', actions: ['view', 'edit'], ownOnly: true });
  });

  it('operador de caixa vende e fecha o próprio turno e não reabre', () => {
    const pos = grant('operador_caixa', 'pos');
    expect(pos?.ownOnly).toBe(true);
    expect(pos?.actions).toEqual(['view', 'create', 'edit']);
    expect(pos?.actions).not.toContain('approve');
    expect(pos?.actions).not.toContain('delete');
  });

  it('comprador edita estoque e não aprova inventário (R-F5-05)', () => {
    expect(grant('comprador', 'inventory')).toEqual({ resource: 'inventory', actions: ['view', 'create', 'edit'], ownOnly: false });
    expect(grant('comprador', 'inventory')?.actions).not.toContain('approve');
  });

  it('estoquista recebe compra e não aprova inventário', () => {
    expect(grant('estoquista', 'purchases')?.actions).toEqual(['view', 'create', 'edit']);
    const inventory = grant('estoquista', 'inventory');
    expect(inventory?.actions).toEqual(['view', 'create', 'edit']);
    expect(inventory?.actions).not.toContain('approve');
    expect(grant('estoquista', 'purchases')?.actions).not.toContain('approve');
  });

  it('atendente edita a agenda (remarca e cancela, R-F5-05) e, desde a FIX-PEND-89, edita as OS para agendá-las (sem abrir, cancelar nem faturar)', () => {
    expect(grant('atendente', 'calendar')).toEqual({ resource: 'calendar', actions: ['view', 'create', 'edit'], ownOnly: false });
    expect(grant('atendente', 'service_orders')).toEqual({ resource: 'service_orders', actions: ['view', 'edit'], ownOnly: false });
  });

  it('R-F5-06: vendedor abre, vende e fecha só o PRÓPRIO turno (pos ver/criar/editar só os seus), sem cancelar venda nem reabrir', () => {
    expect(grant('vendedor', 'pos')).toEqual({ resource: 'pos', actions: ['view', 'create', 'edit'], ownOnly: true });
    expect(grant('vendedor', 'pos')?.actions).not.toContain('delete');
    expect(grant('vendedor', 'pos')?.actions).not.toContain('approve');
    // Mesmo quadro do operador de caixa: quem abre um turno consegue fechá-lo.
    expect(grant('vendedor', 'pos')).toEqual(grant('operador_caixa', 'pos'));
  });

  it('vendedor edita só a própria agenda (R-F5-05)', () => {
    expect(grant('vendedor', 'calendar')).toEqual({ resource: 'calendar', actions: ['view', 'create', 'edit'], ownOnly: true });
  });

  it('a F5 não tira ação que um preset tinha na F4 (base: a matriz gravada pela migração da F4, imutável)', () => {
    // A base vem do SQL da 20261210000100 (provisionamento com a matriz inteira da F4), não do histórico em TS: assim uma
    // remoção nova não some ao ser registrada como "mudança".
    const f4Sql = readFileSync(new URL('../api/src/database/migration/scripts/20261210000100_f4_recursos_de_acesso.sql', import.meta.url), 'utf8');
    const fn = f4Sql.slice(f4Sql.indexOf('CREATE OR REPLACE FUNCTION'), f4Sql.indexOf('$provision$;', f4Sql.indexOf('CREATE OR REPLACE FUNCTION')));
    const matrix = fn.slice(fn.indexOf('JOIN (VALUES'), fn.indexOf(') AS preset_grant('));
    const before = [...matrix.matchAll(/\('(\w+)', '(\w+)', ARRAY\[([^\]]*)\]::text\[\], (true|false)\)/gu)]
      .map((match) => ({ key: match[1]!, resource: match[2]!, actions: [...match[3]!.matchAll(/'([^']*)'/gu)].map((item) => item[1]!), ownOnly: match[4] === 'true' }));
    expect(before.length).toBeGreaterThan(100);
    // F6-A1: a troca de reports do financeiro e do contador (CHANGED_IN_F6A1) é da F6, não da F5.
    const now = presetGrantRowsBeforeF6(PRE_F5_ACCESS_RESOURCES);
    const removed: string[] = [];
    const restricted: string[] = [];
    for (const old of before) {
      const current = now.find((row) => row.key === old.key && row.resource === old.resource);
      for (const action of old.actions) if (!current?.actions.includes(action)) removed.push(`${old.key}.${old.resource}.${action}`);
      if (current && !old.ownOnly && current.ownOnly) restricted.push(`${old.key}.${old.resource}`);
    }
    // R-F5-05: nenhuma exceção — a F5 não remove ação de nenhum preset antigo.
    expect(removed).toEqual([]);
    // A única mudança restritiva permitida (R-F5-05) é a agenda do vendedor virar "só os seus": não remove ação, limita o
    // alcance aos próprios agendamentos.
    expect(restricted).toEqual(['vendedor.calendar']);
  });

  it('vendedor: caixa, OS e agenda só os seus; estoque só ver', () => {
    for (const resource of ['pos', 'service_orders', 'calendar'] as const) {
      expect(grant('vendedor', resource)?.ownOnly, resource).toBe(true);
    }
    expect(grant('vendedor', 'inventory')).toEqual({ resource: 'inventory', actions: ['view'], ownOnly: false });
  });

  it('financeiro aprova pedido e fatura OS, mas não cria compra nem OS', () => {
    expect(grant('financeiro', 'purchases')?.actions).toEqual(['view', 'approve']);
    expect(grant('financeiro', 'service_orders')?.actions).toEqual(['view', 'approve']);
  });

  it('somente leitura vê tudo da F5 e só ver no resto', () => {
    for (const resource of F5_AREA) expect(grant('somente_leitura', resource)?.actions, resource).toEqual(['view']);
    for (const item of PRESET_PROFILES.somente_leitura.grants) expect(item.actions).toEqual(['view']);
  });

  it('fora do quadro da F5, os 8 perfis antigos não mudam; as mudanças estão listadas (ADDED/CHANGED_IN_F5A1)', () => {
    expect(ADDED_IN_F5A1.map(({ key, resource }) => `${key}.${resource}`)).toEqual([
      'financeiro.inventory', 'financeiro.pos', 'vendedor.pos', 'vendedor.inventory', 'contador.inventory', 'contador.pos',
    ]);
    expect(CHANGED_IN_F5A1.map(({ key, resource, after }) => ({ key, resource, after }))).toEqual([
      { key: 'financeiro', resource: 'purchases', after: { actions: ['view', 'approve'], ownOnly: false } },
      { key: 'vendedor', resource: 'calendar', after: { actions: ['view', 'create', 'edit'], ownOnly: true } },
      { key: 'comprador', resource: 'purchases', after: { actions: ['view', 'create', 'edit', 'delete'], ownOnly: false } },
    ]);
    // A matriz de antes da F5 (só os 8 perfis, só os recursos de antes) difere da atual exatamente nesses pontos.
    const before = presetGrantRowsBeforeF5(PRE_F5_ACCESS_RESOURCES);
    const now = presetGrantRowsBeforeF6(PRE_F5_ACCESS_RESOURCES).filter((row) => (PRE_F5_PRESET_PROFILE_KEYS as readonly string[]).includes(row.key));
    const differs = now.filter((row) => !before.some((old) => old.key === row.key && old.resource === row.resource
      && JSON.stringify(old.actions) === JSON.stringify(row.actions) && old.ownOnly === row.ownOnly));
    expect(differs.map((row) => `${row.key}.${row.resource}`).sort()).toEqual([
      ...ADDED_IN_F5A1.map(({ key, resource }) => `${key}.${resource}`),
      ...CHANGED_IN_F5A1.map(({ key, resource }) => `${key}.${resource}`),
    ].sort());
    expect(now.length - before.length).toBe(ADDED_IN_F5A1.length);
  });

  it('concessões novas e o recurso da F5 no fim da lista de cada perfil antigo (a parte anterior fica na mesma ordem)', () => {
    for (const key of PRE_F5_PRESET_PROFILE_KEYS) {
      const rows = PRESET_PROFILES[key].grants.map((item) => item.resource);
      const before = presetGrantRowsBeforeF5(PRE_F5_ACCESS_RESOURCES).filter((row) => row.key === key).map((row) => row.resource);
      expect(rows.slice(0, before.length), key).toEqual(before);
      const tail = rows.slice(before.length);
      const firstF5 = tail.findIndex((resource) => (F5_ACCESS_RESOURCES as readonly string[]).includes(resource));
      if (firstF5 >= 0) {
        expect(tail.slice(firstF5).every((resource) => (F5_ACCESS_RESOURCES as readonly string[]).includes(resource)), key).toBe(true);
      }
    }
  });

  it('mensagem de recusa e trilha de auditoria têm nome em português para ordens de serviço', () => {
    // FIX-F5-O0: rótulo com artigo, como os outros ("o PDV", "a agenda"); "em" + artigo vira contração.
    expect(accessDeniedMessage('ACCESS_ACTION_DENIED', { resource: 'service_orders', action: 'approve' }))
      .toBe('Você não tem permissão para aprovar as ordens de serviço.');
    expect(accessDeniedMessage('ACCESS_OWN_ONLY', { resource: 'service_orders', action: 'edit' }))
      .toBe('Você só pode editar registros seus nas ordens de serviço.');
    expect(accessDeniedMessage('ACCESS_OWN_ONLY', { resource: 'pos', action: 'edit' }))
      .toBe('Você só pode editar registros seus no PDV.');
    expect(accessDeniedMessage('ACCESS_OWN_ONLY', { resource: 'calendar', action: 'view' }))
      .toBe('Você só pode ver registros seus na agenda.');
    expect(accessDeniedMessage('ACCESS_OWN_ONLY', { resource: 'charges', action: 'view' }))
      .toBe('Você só pode ver registros seus em cobranças.');
    expect(restrictedAuditSummary('service_orders', 'create')).toBe('Registro de Ordens de serviço criado');
  });
});
