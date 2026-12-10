/**
 * F3-F1 (item 27 da F2): saúde dos índices de reajuste do Banco Central (SGS). A verificação lê o
 * último IPCA publicado (série 433) nos últimos 4 meses — serviço público, sem credencial, sem custo e
 * sem dado de cliente. Sem valor publicado na janela → `degradado` (nunca "ok" inventado).
 */
import { businessToday } from '../../../../../shared/src/finance.js';
import { createIndexRateProvider, indexRatesIntegrationStatus, lastMonths, SGS_SERIES } from '../../index-rates/index.js';

import type { ProviderHealth } from '../../provider-health.types.js';
import type { ProviderHealthEntryFactory } from '../registry.js';

const brMonth = (month: string) => `${month.slice(5, 7)}/${month.slice(0, 4)}`;

export const bcbSgsHealthEntry: ProviderHealthEntryFactory = (deps) => ({
  id: 'indices-reajuste',
  name: 'Índices de reajuste (Banco Central)',
  group: 'cadastros',
  async mode() {
    return indexRatesIntegrationStatus(deps.env).mode;
  },
  async check(): Promise<ProviderHealth> {
    const now = deps.now?.() ?? new Date();
    const checkedAt = now.toISOString();
    const { provider } = createIndexRateProvider(deps.env);
    if (!provider) {
      return { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'Índices desligados neste ambiente.' };
    }
    const months = lastMonths(businessToday(now).slice(0, 7), 4);
    const started = Date.now();
    try {
      const values = await provider.monthly('ipca', months[0]!, months[months.length - 1]!);
      const latencyMs = Date.now() - started;
      const latest = values[values.length - 1];
      if (!latest) {
        return { status: 'degradado', checkedAt, latencyMs, message: `O Banco Central respondeu, mas não há IPCA (série ${SGS_SERIES.ipca}) publicado nos últimos 4 meses.` };
      }
      return { status: 'ok', checkedAt, latencyMs, message: `O Banco Central respondeu: o último IPCA publicado é de ${brMonth(latest.month)}.` };
    } catch {
      return { status: 'falha', checkedAt, latencyMs: Date.now() - started, message: 'O serviço de índices do Banco Central não respondeu como esperado.' };
    }
  },
  nextAction(mode, health) {
    if (mode === 'desligado') return 'Desligado: os reajustes por índice ficam parados. Peça ao administrador para ligar os índices do Banco Central.';
    if (health?.status === 'falha') return 'Os reajustes esperam o Banco Central voltar; verifique de novo mais tarde.';
    if (mode === 'simulador') return 'Simulador local, só para teste: em produção use o Banco Central.';
    return null;
  },
});
