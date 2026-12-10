import { describe, expect, it } from 'vitest';

import { createBillingPlanFeatures, createBillingPlansFromEnv } from '../api/src/billing/plans/billing-plan.catalog.js';
import { workspaceModuleFeatureKeys } from '../api/src/workspace-records/index.js';
import { requiredWorkspaceModuleForResource } from '../api/src/routes/workspace-records/workspace-records.handlers.js';
import { ResourceMovedError, assertWorkspaceResourceNotMoved } from '../api/src/workspace-records/moved-resources.js';
import { FEATURE_MATRIX, PLAN_CODES, featureForModule, planSellsFeature, plansForModule } from '../shared/src/plan-matrix.js';

import type { AppEnv } from '../api/src/config/env.js';

/**
 * A matriz comercial é declarada uma vez. Estes testes verificam as duas
 * direções que importam para o cliente e para a receita:
 *
 *   plano vende o recurso  → o direito EXISTE  (ALLOW)
 *   plano não vende        → o direito NÃO existe (DENY)
 *
 * Antes disso havia cinco declarações independentes da mesma verdade, e elas
 * discordavam: o Starter era anunciado com WhatsApp e entregue sem; Relatórios
 * era vendido no Professional e liberado no Business; Financeiro, Marketplace,
 * PDV e API eram vendidos como Business e liberados para todo mundo.
 */

function entitlements() {
  const plans = createBillingPlansFromEnv({} as AppEnv);
  const byCode = new Map(plans.map((plan) => [String(plan.code), createBillingPlanFeatures(plan)]));
  return (planCode: string, featureKey: string): boolean | undefined =>
    byCode.get(planCode)?.find((feature) => feature.featureKey === featureKey)?.enabled;
}

describe('matriz comercial: direito concedido em cada plano', () => {
  it.each(PLAN_CODES)('%s recebe exatamente o que a matriz declara', (planCode) => {
    const enabled = entitlements();
    const divergencias: string[] = [];

    for (const feature of FEATURE_MATRIX) {
      const deveria = planSellsFeature(planCode, feature.key);
      const concedido = enabled(planCode, feature.key);
      if (concedido !== deveria) {
        divergencias.push(`${feature.key}: matriz diz ${deveria ? 'vende' : 'não vende'}, catálogo concede ${concedido}`);
      }
    }

    expect(divergencias).toEqual([]);
  });

  it('nega o que o plano não comercializa, plano a plano', () => {
    const enabled = entitlements();

    // D18: todas as funções em todos os planos. Starter, Professional e
    // Business recebem tudo, inclusive financeiro, PDV, API, Sofia e relatórios;
    // o único direito que eles não compram é o suporte prioritário.
    for (const plano of ['starter', 'professional', 'business'] as const) {
      for (const feature of FEATURE_MATRIX) {
        expect(enabled(plano, feature.key)).toBe(feature.key !== 'support.priority');
      }
    }

    // Enterprise: tudo.
    for (const feature of FEATURE_MATRIX) {
      expect(enabled('enterprise', feature.key)).toBe(true);
    }
  });
});

describe('a guarda que a API aplica usa a mesma matriz', () => {
  it('mapeia cada módulo comercial ao direito que a matriz declara', () => {
    // workspaceModuleFeatureKeys é o mapa que assertEnabled consulta antes de
    // devolver dados. Se ele divergir da matriz, a API libera o que a página de
    // preços não vende — que foi exatamente o caso de /api/finance.
    for (const [moduleId, featureKey] of Object.entries(workspaceModuleFeatureKeys)) {
      expect(featureForModule(moduleId)).toBe(featureKey);
    }
  });

  it('libera Financeiro, PDV e API em todos os planos (D18)', () => {
    expect([...plansForModule('finance')]).toEqual([...PLAN_CODES]);
    expect([...plansForModule('pos')]).toEqual([...PLAN_CODES]);
    expect([...plansForModule('api-dev')]).toEqual([...PLAN_CODES]);
  });

  it('não deixa nenhum módulo comercial sem direito associado', () => {
    // Um módulo sem chave passa direto pela guarda: era assim que o Financeiro
    // respondia a qualquer plano.
    for (const moduleId of ['finance', 'pos', 'api-dev', 'reports', 'contracts', 'whatsapp', 'automations']) {
      expect(featureForModule(moduleId)).toBeTruthy();
    }
  });
});

describe('a API não pode ser contornada pela URL', () => {
  it('o financeiro antigo de registros não devolve dado em plano nenhum (F3-C5: 410 antes de qualquer conferência)', () => {
    // Antes do corte, o mapeamento recurso → módulo impedia `GET /api/finance` de responder em qualquer
    // plano. Desde a F3-C5 as rotas genéricas do financeiro antigo respondem 410 RESOURCE_MOVED a todos,
    // antes de módulo, acesso ou banco: não há mais dado para proteger por plano (e o recurso sai do mapa).
    for (const resource of ['finance', 'finance-categories', 'finance-cost-centers'] as const) {
      expect(requiredWorkspaceModuleForResource(resource)).toBeUndefined();
      expect(() => assertWorkspaceResourceNotMoved(resource)).toThrow(ResourceMovedError);
    }
    expect(featureForModule('finance')).toBe('modules.business');
  });

  it('exige o módulo certo nos demais recursos comerciais', () => {
    expect(requiredWorkspaceModuleForResource('automations')).toBe('automations');
    expect(requiredWorkspaceModuleForResource('contracts')).toBe('contracts');
    expect(requiredWorkspaceModuleForResource('health-score-settings')).toBe('reports');
  });

  it('não passa a exigir direito de recursos que todo plano tem', () => {
    // Contatos, tarefas e produtos são núcleo: exigir um direito aqui quebraria
    // todos os planos. O teste existe para que a correção acima não vaze.
    for (const resource of ['contacts', 'tasks', 'products', 'deals'] as const) {
      expect(requiredWorkspaceModuleForResource(resource)).toBeUndefined();
    }
  });
});
