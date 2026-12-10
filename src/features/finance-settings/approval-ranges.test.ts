import { describe, expect, it } from "vitest";

import { checkRanges, followMax, rowsFromPolicies, type RangeRow } from "./approval-ranges";

const row = (minText: string, maxText: string, approvals = 1, noCeiling = false, minAuto = false): RangeRow => ({ key: `k-${minText}-${maxText}`, minText, maxText, noCeiling, approvals, minAuto });

describe("alçadas: faixas sem buraco nem sobreposição (mesma regra do servidor)", () => {
  it("o padrão do DZ23 (R$ 5.000,00) é aceito e vira centavos em ordem", () => {
    const check = checkRanges(rowsFromPolicies([{ minCents: 0, maxCents: 500_000, requiredApprovals: 1 }, { minCents: 500_001, maxCents: null, requiredApprovals: 2 }]));
    expect(check.general).toEqual([]);
    expect(check.policies).toEqual([{ minCents: 0, maxCents: 500_000, requiredApprovals: 1 }, { minCents: 500_001, maxCents: null, requiredApprovals: 2 }]);
  });

  it("faixa sobreposta: o erro cita os dois valores em reais", () => {
    const rows = [row("0,00", "5.000,00"), row("3.000,00", "", 2, true)];
    const check = checkRanges(rows);
    expect(check.policies).toBeNull();
    expect(check.rows.get(rows[1]!.key)!.join(" ")).toMatch(/Sobreposta.*R\$ 3\.000,00.*R\$ 5\.000,00/u);
  });

  it("buraco: diz de quanto a quanto nenhum lote teria regra", () => {
    const rows = [row("0,00", "5.000,00"), row("6.000,00", "", 2, true)];
    const check = checkRanges(rows);
    expect(check.rows.get(rows[1]!.key)!.join(" ")).toMatch(/Buraco.*R\$ 5\.000,01 a R\$ 5\.999,99/u);
  });

  it("a primeira faixa começa em zero; a última não tem teto; fim menor que o começo", () => {
    expect(checkRanges([row("1,00", "", 1, true)]).rows.size).toBe(1);
    expect(checkRanges([row("0,00", "10,00")]).rows.size).toBe(1);
    expect(checkRanges([row("10,00", "5,00")]).rows.size).toBe(1);
  });

  it("valor inválido, vazio e mais de 3 aprovações", () => {
    expect(checkRanges([row("abc", "", 1, true)]).policies).toBeNull();
    expect(checkRanges([row("0,00", "", 1, false)]).policies).toBeNull();
    expect(checkRanges([row("0,00", "", 4, true)]).policies).toBeNull();
    expect(checkRanges([]).general).toContain("Cadastre pelo menos uma faixa.");
  });

  it("a ordem digitada não importa: confere ordenado", () => {
    const check = checkRanges([row("500.000,01", "", 2, true), row("0,00", "500.000,00")]);
    expect(check.policies).toEqual([{ minCents: 0, maxCents: 50_000_000, requiredApprovals: 1 }, { minCents: 50_000_001, maxCents: null, requiredApprovals: 2 }]);
  });

  it("mudar o 'Até' leva a próxima faixa para 1 centavo depois", () => {
    const rows = [row("0,00", "5.000,00"), row("5.000,01", "", 2, true, true)];
    const next = followMax(rows, 0, "8.000,00");
    expect(next[1]!.minText).toBe("8.000,01");
    const manual = followMax([row("0,00", "5.000,00"), row("9.000,00", "", 2, true)], 0, "8.000,00");
    expect(manual[1]!.minText).toBe("9.000,00");
  });
});
