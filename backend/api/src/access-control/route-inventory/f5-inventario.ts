import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-B5: inventário com contagem cega e ajuste aprovado (ADR-0007 §2.6 (2), §2.9 T1, §2.10). Tudo decide pelo perfil ANTES
 * do corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*. Só a empresa da sessão (RLS); inventário de depósito de
 * unidade fora do acesso do usuário some da lista e dá 404, igual ao inexistente (só o dono vê todas as unidades; sem
 * unidade = só depósitos sem unidade). Significado das ações (F5-A1): editar = abrir, contar e encerrar a contagem; aprovar =
 * revisar (prévia) e aprovar o ajuste; excluir = cancelar. Contagem cega: leitura e contagem nunca devolvem saldo esperado
 * nem custo; valor (estimado e real) só para quem pode ver custo (R-F5-08).
 */
const UNIT = 'F5-B5: só depósitos da empresa e das unidades do usuário; de outra empresa ou unidade → 404.';
const BLIND = 'Contagem cega: sem saldo esperado nem custo.';
const COST = 'Valor só com inventory.edit, purchases.view ou leitura do financeiro sem "só os seus" (R-F5-08, R-F5-20).';

export const inventoryCountsRouteAccess: RouteAccessFragment = {
  name: 'f5-inventario',
  routes: {
    'GET /api/inventory/v2/counts': deny([['inventory', 'view']], `${UNIT} created_at DESC, id DESC.`),
    'GET /api/inventory/v2/counts/:id': deny([['inventory', 'view']], `${UNIT} ${BLIND} Snapshot só sem cegueira ou depois de aprovado.`),
    'POST /api/inventory/v2/counts': deny([['inventory', 'edit']], `${UNIT} Idempotente; um inventário ativo por depósito (409 INVENTORY_COUNT_LOCATION_BUSY).`),
    'POST /api/inventory/v2/counts/:id/items': deny([['inventory', 'edit']], `${UNIT} ${BLIND} Segunda pessoa no mesmo item → 409; recontagem explícita.`),
    'POST /api/inventory/v2/counts/:id/close': deny([['inventory', 'edit']], `${UNIT} contando → em_revisao.`),
    'GET /api/inventory/v2/counts/:id/review': deny([['inventory', 'approve']], `${UNIT} Valor estimado fora do previewHash. ${COST}`),
    'POST /api/inventory/v2/counts/:id/approve': deny([['inventory', 'approve']],
      `${UNIT} previewHash velho → 409 INVENTORY_PREVIEW_STALE; ajustes pelo razão numa transação; idempotente; quem contou não aprova se houver outro aprovador.`),
    'POST /api/inventory/v2/counts/:id/cancel': deny([['inventory', 'delete']], `${UNIT} Só aberta, contando ou em revisão.`),
  },
};
