import { beforeEach, describe, expect, it } from "vitest";

import * as store from "./healthScoreStore";

/**
 * F6-I2: a conta da saúde do cliente saiu do navegador (`backend/api/src/reports/indicators/customer-health.service.ts`).
 * As asserções da conta (etapa ganha, vencida, tarefa pelo dia da empresa) foram para
 * `backend/tests/customer-health-service.test.ts`; a correspondência está em evidencias/F06/I2/README.md.
 * Aqui sobra o que é do navegador: rótulos das faixas e os pesos antigos, oferecidos uma vez para a empresa.
 */
const KEY = "dz23.health_score::co_acme";
const { useHealthScoreStore } = store;

async function rehydrateWith(state: Record<string, unknown>) {
  window.localStorage.setItem(KEY, JSON.stringify({ state, version: 0 }));
  await useHealthScoreStore.persist.rehydrate();
}

describe("healthScoreStore (F6-I2)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useHealthScoreStore.setState({ legacySettings: null });
  });

  it("não exporta mais nenhuma conta", () => {
    expect(store).not.toHaveProperty("computeSnapshot");
    expect(store).not.toHaveProperty("bandOf");
  });

  it("tem rótulo para as cinco faixas do servidor", () => {
    expect(Object.entries(store.BAND_META).map(([band, meta]) => [band, meta.label])).toEqual([
      ["critico", "Crítico"], ["em_risco", "Em risco"], ["neutro", "Neutro"], ["saudavel", "Saudável"], ["promotor", "Promotor"],
    ]);
  });

  it("pesos e ajustes guardados por versão antiga ficam à espera de ser trazidos, e só uma vez", async () => {
    await rehydrateWith({ config: { weights: { engajamento: 0.5, financeiro: 0.3, suporte: 0.1, recencia: 0.1 } }, overrides: { "c-1": 80, ruim: 300 }, notes: {} });
    expect(useHealthScoreStore.getState().legacySettings).toEqual({
      weights: { engajamento: 0.5, financeiro: 0.3, suporte: 0.1, recencia: 0.1 }, overrides: { "c-1": 80 },
    });
    useHealthScoreStore.getState().clearLegacySettings();
    await useHealthScoreStore.persist.rehydrate();
    expect(useHealthScoreStore.getState().legacySettings).toBeNull();
  });

  it("quem só tinha o padrão, ou dado corrompido, não vê oferta nenhuma", async () => {
    await rehydrateWith({ config: store.DEFAULT_HEALTH_CONFIG, overrides: {}, notes: {} });
    expect(useHealthScoreStore.getState().legacySettings).toBeNull();
    await rehydrateWith({ config: { weights: { engajamento: "muito" } }, overrides: [] });
    expect(useHealthScoreStore.getState().legacySettings).toBeNull();
  });
});
