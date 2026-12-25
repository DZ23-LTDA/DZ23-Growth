import { describe, expect, it } from 'vitest';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { reportOwnOnly } from '../api/src/reports/engine/index.js';

import type { AccessGrant, EffectiveAccess } from '../api/src/access-control/access.types.js';

/*
 * FIX-F6-W2 (auditoria da onda 2, Qwen B parte 8): o relatório de compras deduzia "só os seus" por
 * `!decideAccess(..., { record: {} }).allowed` — um registro vazio que reprova. Isso mistura DONO com ESCOPO de conta e
 * centro de custo: num recurso com escopo (contas a receber/pagar), um perfil SEM "só os seus" mas restrito a um centro
 * de custo também reprova e seria tratado como "só os seus". `reportOwnOnly` responde a pergunta certa, pelas
 * concessões. Dados SINTETICOS.
 */
const grant = (resource: AccessGrant['resource'], ownOnly: boolean, actions: AccessGrant['actions'] = ['view']): AccessGrant => ({ resource, actions, ownOnly });
const access = (grants: AccessGrant[], extra: Partial<EffectiveAccess> = {}): EffectiveAccess => ({
  profileId: 'perfil-SINTETICO', profileName: 'Perfil SINTETICO', isOwner: false, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' }, ...extra,
});

describe('reportOwnOnly — "só os seus" pelas concessões, sem registro de mentira (FIX-F6-W2)', () => {
  it('dono da empresa nunca é "só os seus"', () => {
    expect(reportOwnOnly(access([], { isOwner: true }), 'purchases')).toBe(false);
  });

  it('concessão de ver sem "só os seus" → false; só com "só os seus" → true', () => {
    expect(reportOwnOnly(access([grant('purchases', false)]), 'purchases')).toBe(false);
    expect(reportOwnOnly(access([grant('purchases', true)]), 'purchases')).toBe(true);
  });

  it('basta UMA concessão sem "só os seus" para ver tudo (a mesma regra do decideAccess)', () => {
    expect(reportOwnOnly(access([grant('purchases', true), grant('purchases', false)]), 'purchases')).toBe(false);
  });

  it('a concessão de outra ação não conta para ver', () => {
    expect(reportOwnOnly(access([grant('purchases', false, ['create']), grant('purchases', true)]), 'purchases')).toBe(true);
  });

  it('sem nenhuma concessão de ver → true (falha fechada: nunca "vê tudo")', () => {
    expect(reportOwnOnly(access([]), 'purchases')).toBe(true);
  });

  it('escopo de centro de custo restrito NÃO é "só os seus" (o registro vazio confundia as duas coisas)', () => {
    const restrito = access([grant('finance_receivables', false)], { scopes: { bankAccountIds: 'all', costCenterIds: ['cc-SINTETICO'] } });
    // O atalho antigo reprova o registro vazio por causa do ESCOPO, não do dono:
    expect(decideAccess('ator-SINTETICO', restrito, { resource: 'finance_receivables', action: 'view', record: {} }).allowed).toBe(false);
    expect(reportOwnOnly(restrito, 'finance_receivables')).toBe(false);
  });
});
