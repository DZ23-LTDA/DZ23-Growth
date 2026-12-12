import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadEnv } from '../api/src/config/env.js';
import { financialEffectEnvironments, financialEffectGuard, generatesFinancialEffect } from '../api/src/fiscal/issuance/financial-effects.js';
import { resolveOpenNotasMode } from '../api/src/fiscal/providers/open-notas/open-notas.config.js';
import { createFiscalProviderRegistry } from '../api/src/fiscal/providers/registry.js';
import { validEnv } from './helpers/env.js';

/*
 * F4-J3 (passo 2) + FIX-O9 (item 4): a decisão R-F4-18 (nota de `simulacao` gera efeito financeiro) só é segura se um deploy de
 * produção NUNCA rodar simulador fiscal. Prova, num lugar só:
 *   1. NODE_ENV=production com FISCAL_SIMULATOR=on (Focus) ou OPEN_NOTAS_BR_MODE=simulador (open_notas_br) é recusado na
 *      validação de ambiente (loadEnv) — a subida falha; sem o modo declarado, produção resolve `none` (nunca simulador);
 *   2. defesa em profundidade: o registro de emissores também recusa simulador em produção (quem montar sem o loadEnv);
 *   3. `generatesFinancialEffect('simulacao')` só é verdadeiro fora de produção; em produção, nota de simulação nunca gera
 *      efeito e registra log de erro (o filtro do banco segue o mesmo conjunto).
 * O controle mostra o mesmo ambiente aceito fora de produção, com o simulador em loopback.
 */
const CASOS = [
  { chave: 'FISCAL_SIMULATOR', valor: 'on', extra: { FOCUS_NFE_SIMULATOR_URL: 'http://127.0.0.1:4670' }, codigo: 'FISCAL_SIMULATOR_FORBIDDEN_IN_PRODUCTION' },
  { chave: 'OPEN_NOTAS_BR_MODE', valor: 'simulador', extra: { OPEN_NOTAS_BR_BASE_URL: 'http://127.0.0.1:4680' }, codigo: 'OPEN_NOTAS_BR_SIMULATOR_FORBIDDEN_IN_PRODUCTION' },
] as const;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('F4-J3 / FIX-O9 (4): produção recusa o simulador fiscal na subida', () => {
  it('produção sem simulador é aceita e, sem o modo declarado, o open_notas_br fica desligado (nunca simulador)', () => {
    const env = loadEnv(validEnv({ NODE_ENV: 'production' }));
    expect(env.NODE_ENV).toBe('production');
    expect(env.FISCAL_SIMULATOR).toBe('off');
    expect(resolveOpenNotasMode(env)).toBe('none');
    const registry = createFiscalProviderRegistry(env);
    expect([registry.isSimulator('open_notas_br'), registry.isSimulator('focus_nfe')]).toEqual([false, false]);
  });

  for (const caso of CASOS) {
    it(`${caso.chave}=${caso.valor} com NODE_ENV=production → ${caso.codigo}`, () => {
      expect(() => loadEnv(validEnv({ NODE_ENV: 'production', [caso.chave]: caso.valor, ...caso.extra }))).toThrow(caso.codigo);
    });

    it(`${caso.chave}=${caso.valor} fora de produção, em loopback, é aceito (controle)`, () => {
      const env = loadEnv(validEnv({ NODE_ENV: 'development', [caso.chave]: caso.valor, ...caso.extra }));
      expect(env[caso.chave]).toBe(caso.valor);
    });

    it(`${caso.chave}=${caso.valor} em produção também é recusado pelo registro de emissores (sem passar pelo loadEnv)`, () => {
      expect(() => createFiscalProviderRegistry({ NODE_ENV: 'production', [caso.chave]: caso.valor, ...caso.extra }))
        .toThrow(/SIMULATOR_FORBIDDEN_IN_PRODUCTION/u);
    });
  }
});

describe('FIX-O9 (4): R-F4-18 com defesa em profundidade — simulação só gera efeito fora de produção', () => {
  it('fora de produção: produção e simulação geram efeito; homologação e desconhecido não', () => {
    vi.stubEnv('NODE_ENV', 'test');
    expect(['producao', 'simulacao', 'homologacao', 'outro', null].map(generatesFinancialEffect)).toEqual([true, true, false, false, false]);
    expect(financialEffectEnvironments()).toEqual(['producao', 'simulacao']);
  });

  it('em produção: nota de simulação NUNCA gera efeito e registra log de erro; produção continua gerando', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const report = vi.spyOn(financialEffectGuard, 'report').mockImplementation(() => undefined);
    expect(generatesFinancialEffect('simulacao')).toBe(false);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ event: 'fiscal_simulation_in_production', environment: 'simulacao' }));
    expect(generatesFinancialEffect('producao')).toBe(true);
    expect(generatesFinancialEffect('homologacao')).toBe(false);
    expect(financialEffectEnvironments()).toEqual(['producao']);
  });
});
