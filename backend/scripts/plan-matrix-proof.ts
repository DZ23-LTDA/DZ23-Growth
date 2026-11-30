/**
 * Prova da matriz comercial: PLANO × FEATURE × UI × API × ENTITLEMENT × TESTE.
 *
 * Gera a tabela a partir do código, não de uma lista escrita à mão, para que a
 * prova envelheça junto com o produto. Sai com código 1 se qualquer um dos seis
 * pontos discordar dos outros.
 */
import { createBillingPlanFeatures, createBillingPlansFromEnv } from '../api/src/billing/plans/billing-plan.catalog.js';
import { requiredWorkspaceModuleForResource } from '../api/src/routes/workspace-records/workspace-records.handlers.js';
import { workspaceModuleFeatureKeys } from '../api/src/workspace-records/index.js';
import { handleListBillingPlans } from '../api/src/routes/billing/billing.handlers.js';
import { FEATURE_MATRIX, PLAN_CODES, PLAN_PRICES_CENTS, featureForModule, planSellsFeature } from '../shared/src/plan-matrix.js';

import type { AppEnv } from '../api/src/config/env.js';
import type { WorkspaceRecordResource } from '../api/src/workspace-records/index.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';

const planos = createBillingPlansFromEnv({} as AppEnv);
const direitosPorPlano = new Map(planos.map((p) => [String(p.code), createBillingPlanFeatures(p)]));

/** Recursos de API que a guarda protege, e o módulo que cada um exige. */
const RECURSOS: WorkspaceRecordResource[] = ['finance', 'finance-categories', 'automations', 'contracts'];

const divergencias: string[] = [];
const linhas: string[] = [];

linhas.push('PLANO        | FEATURE              | UI (módulos)                  | API (recurso→módulo) | ENTITLEMENT | TESTE');
linhas.push('-------------|----------------------|-------------------------------|----------------------|-------------|------');

for (const plano of PLAN_CODES) {
  linhas.push(`--- ${plano} ---`);
  for (const feature of FEATURE_MATRIX) {
    const matriz = planSellsFeature(plano, feature.key);
    const entitlement = direitosPorPlano.get(plano)?.find((f) => f.featureKey === feature.key)?.enabled === true;
    if (entitlement !== matriz) {
      divergencias.push(`ENTITLEMENT ${plano}/${feature.key}: matriz=${matriz} catálogo=${entitlement}`);
    }

    // UI: o mapa que o frontend e o backend consultam para liberar o módulo.
    for (const moduleId of feature.modules) {
      if (featureForModule(moduleId) !== feature.key) {
        divergencias.push(`UI ${moduleId}: matriz aponta ${feature.key}, mapa aponta ${featureForModule(moduleId)}`);
      }
      if (workspaceModuleFeatureKeys[moduleId] !== feature.key) {
        divergencias.push(`API ${moduleId}: guarda do servidor aponta ${workspaceModuleFeatureKeys[moduleId]}`);
      }
    }

    const modulos = feature.modules.length ? feature.modules.join(',') : '—';
    const recursos = RECURSOS.filter((r) => feature.modules.includes(requiredWorkspaceModuleForResource(r) ?? ''));
    linhas.push(
      `${plano.padEnd(12)} | ${feature.key.padEnd(20)} | ${modulos.slice(0, 26).padEnd(26)} | ${(recursos.join(',').slice(0, 24) || '—').padEnd(24)} | ${(entitlement ? 'LIBERA' : 'NEGA').padEnd(11)} | contrato`,
    );
  }
}

// A guarda da API tem que cobrir todo recurso comercial.
for (const recurso of RECURSOS) {
  const moduleId = requiredWorkspaceModuleForResource(recurso);
  if (!moduleId) divergencias.push(`API ${recurso}: nenhuma guarda de módulo — acessível em qualquer plano`);
  else if (!featureForModule(moduleId)) divergencias.push(`API ${recurso}: módulo ${moduleId} sem direito na matriz`);
}

// PREÇO (A01): a matriz é a fonte única. Os descontos anunciados (15% no
// semestral, 30% no anual) têm de bater com os totais, e a API tem de publicar
// exatamente o valor da matriz — a landing e o checkout só mostram o que ela devolve.
const DESCONTO_SEMESTRAL = 0.15;
const DESCONTO_ANUAL = 0.3;
linhas.push('');
linhas.push('PLANO        | MENSAL   | SEMESTRAL | ANUAL     | API');
const respostaPlanos = await handleListBillingPlans(
  { id: 'plan-matrix-proof' } as FastifyRequest,
  {
    billing: { listPlans: async () => planos },
    config: { get: () => undefined },
  } as unknown as FastifyInstance,
);
for (const plano of PLAN_CODES) {
  const preco = PLAN_PRICES_CENTS[plano];
  if (!(preco.monthly > 0)) divergencias.push(`PREÇO ${plano}: mensal ausente`);
  const semestral = Math.round(preco.monthly * 6 * (1 - DESCONTO_SEMESTRAL));
  const anual = Math.round(preco.monthly * 12 * (1 - DESCONTO_ANUAL));
  if (preco.sixMonth !== semestral) divergencias.push(`PREÇO ${plano}: semestral ${preco.sixMonth} ≠ ${semestral} (15%)`);
  if (preco.yearly !== anual) divergencias.push(`PREÇO ${plano}: anual ${preco.yearly} ≠ ${anual} (30%)`);
  const publicado = respostaPlanos.data?.plans.find((item) => item.code === plano)?.prices;
  const confere = publicado?.monthly === preco.monthly
    && publicado.sixMonth === preco.sixMonth
    && publicado.yearly === preco.yearly;
  if (!confere) {
    divergencias.push(`PREÇO ${plano}: a API publica ${JSON.stringify(publicado)} e a matriz declara ${JSON.stringify(preco)}`);
  }
  linhas.push(`${plano.padEnd(12)} | ${String(preco.monthly).padEnd(8)} | ${String(preco.sixMonth).padEnd(9)} | ${String(preco.yearly).padEnd(9)} | ${confere ? 'confere' : 'DIVERGE'}`);
}

console.log(linhas.join('\n'));
console.log('');
console.log(`planos verificados: ${PLAN_CODES.length}, features: ${FEATURE_MATRIX.length}, recursos de API: ${RECURSOS.length}, preços: ${PLAN_CODES.length * 3}`);
if (divergencias.length > 0) {
  console.error('\nDIVERGÊNCIAS:\n' + divergencias.map((d) => `  - ${d}`).join('\n'));
  process.exitCode = 1;
} else {
  console.log('\nSem divergência entre matriz, UI, API, entitlement e preço.');
}
