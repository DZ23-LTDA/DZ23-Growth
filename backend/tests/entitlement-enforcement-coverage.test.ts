import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { FEATURE_MATRIX, PLAN_CODES, planSellsFeature } from '../shared/src/plan-matrix.js';
import { workspaceModuleFeatureKeys } from '../api/src/workspace-records/index.js';

/**
 * Um direito que nenhuma rota consulta não restringe nada.
 *
 * A matriz declarava `api.public` como Business e acima, e as dez rotas de
 * desenvolvedor verificavam apenas RBAC — qualquer plano com um operador criava
 * chave de API. Descoberto desligando o
 * direito e vendo a rota responder 200 mesmo assim.
 *
 * A matriz é declaração de intenção; sem alguém consultando, é decoração.
 */

const RAIZ = resolve(import.meta.dirname, '..', 'api', 'src');

function fontes(): string {
  let texto = '';
  const pilha = [RAIZ];
  while (pilha.length > 0) {
    const dir = pilha.pop()!;
    for (const entrada of readdirSync(dir, { withFileTypes: true })) {
      const caminho = join(dir, entrada.name);
      if (entrada.isDirectory()) pilha.push(caminho);
      else if (entrada.name.endsWith('.ts') && !entrada.name.endsWith('.test.ts')) {
        texto += readFileSync(caminho, 'utf8');
      }
    }
  }
  return texto;
}

const CODIGO = fontes();

/**
 * Direitos que valem para todo plano e se diferenciam por limite, não por
 * liga/desliga: nenhuma rota precisa negá-los, porque nenhum plano os nega.
 */
const POR_LIMITE = new Set(['workspace.core', 'companies.context', 'users.seats', 'storage.core']);

/** Compromissos de atendimento, sem rota que os opere. */
const SEM_ROTA = new Set(['support.priority']);

describe('todo direito que algum plano nega é verificado em algum lugar', () => {
  it('nenhum recurso premium fica sem guarda', () => {
    const semGuarda: string[] = [];

    for (const feature of FEATURE_MATRIX) {
      if (POR_LIMITE.has(feature.key) || SEM_ROTA.has(feature.key)) continue;
      // Só interessa o que algum plano nega: o que todos têm não restringe nada.
      const algumNega = PLAN_CODES.some((plano) => !planSellsFeature(plano, feature.key));
      if (!algumNega) continue;

      const literal = CODIGO.includes(`featureKey: '${feature.key}'`);
      const viaModulo = feature.modules.some((moduleId) => workspaceModuleFeatureKeys[moduleId] === feature.key);
      if (!literal && !viaModulo) semGuarda.push(feature.key);
    }

    expect(semGuarda, 'direitos declarados na matriz que nenhuma rota consulta').toEqual([]);
  });

  it('o que estava descoberto segue coberto', () => {
    // Pinados por nome: foram encontrados por teste negativo contra a produção.
    expect(CODIGO).toContain("featureKey: 'api.public'");
  });

  it('olhou código de verdade, para um caminho vazio não passar', () => {
    expect(CODIGO.length).toBeGreaterThan(500_000);
    expect(FEATURE_MATRIX.length).toBeGreaterThan(10);
  });
});
