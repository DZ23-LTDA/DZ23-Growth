import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

/*
 * F6-F1 (REQ-F6-041): nenhum cálculo no navegador. Total, variação, percentual, média e conferência vêm prontos do servidor; a
 * tela só formata (`formatCents`, `formatBp`, DD/MM/AAAA). Esta varredura procura, no código de produção das telas de
 * Relatórios, as formas de conta que somavam e arredondavam no navegador (`reduce(`, `/ 100`, `* 100`, `Math.round`,
 * `toFixed(`). Não há exceção comentada. Testes ficam de fora (eles conferem números fechados à mão).
 */
const ROOT = join(__dirname, "..", "..", "..");
const PADROES: Array<[string, RegExp]> = [
  ["reduce(", /\breduce\s*\(/u],
  ["/ 100", /\/\s*100\b/u],
  ["* 100", /\*\s*100\b/u],
  ["Math.round", /Math\.round/u],
  ["toFixed(", /\.toFixed\s*\(/u],
];

function arquivosDeProducao(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return arquivosDeProducao(full);
    return /\.(ts|tsx)$/u.test(name) && !/\.test\.(ts|tsx)$/u.test(name) && name !== "test-utils.tsx" ? [full] : [];
  });
}

// F6-L1: a saúde do cliente (tela e api) também é número de relatório: o servidor calcula, a tela só mostra.
const ALVOS = [
  ...arquivosDeProducao(join(ROOT, "src", "features", "reports")),
  ...arquivosDeProducao(join(ROOT, "src", "features", "health-score")),
  join(ROOT, "src", "pages", "ReportsPage.tsx"),
  join(ROOT, "src", "pages", "HealthScorePage.tsx"),
];

describe("sem cálculo no navegador (src/features/reports/**, src/features/health-score/**, ReportsPage e HealthScorePage)", () => {
  it("a varredura enxerga a tela e os componentes de Relatórios", () => {
    const nomes = ALVOS.map((file) => relative(ROOT, file).replaceAll("\\", "/"));
    expect(nomes).toEqual(expect.arrayContaining([
      "src/pages/ReportsPage.tsx", "src/features/reports/api.ts", "src/features/reports/ReportViewer.tsx", "src/features/reports/OperationalSummary.tsx",
      "src/features/reports/ReportLibrary.tsx", "src/features/reports/MetricInfoPanel.tsx", "src/features/reports/ComparisonBadge.tsx",
      "src/features/reports/ReconciliationNotice.tsx", "src/features/reports/PeriodPicker.tsx", "src/features/reports/ReportFilters.tsx",
      "src/pages/HealthScorePage.tsx", "src/features/health-score/healthScoreSettingsApi.ts",
    ]));
  });

  it.each(PADROES)("nenhum arquivo de produção usa %s", (_nome, padrao) => {
    const achados = ALVOS.flatMap((file) => readFileSync(file, "utf8").split("\n")
      .map((linha, index) => ({ linha, numero: index + 1 }))
      .filter(({ linha }) => padrao.test(linha.replace(/\/\/.*$/u, "")))
      .map(({ numero }) => `${relative(ROOT, file).replaceAll("\\", "/")}:${numero}`));
    expect(achados).toEqual([]);
  });
});
