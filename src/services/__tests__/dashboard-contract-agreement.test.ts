import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * O que o frontend espera receber tem de existir no contrato que a API publica.
 *
 * O espelho do defeito do `basis`: lá o serviço produzia o campo e o esquema o
 * descartava; aqui o risco é o inverso — o DTO do frontend declarar um campo que
 * o esquema de resposta nunca declarou, e a interface renderizar `undefined`.
 * O TypeScript não vê: o DTO é escrito à mão de um lado e o esquema do outro.
 */

function chavesDoTipo(fonte: string, nome: string): Set<string> {
  const bloco = new RegExp(`export interface ${nome} \\{([\\s\\S]*?)\\n\\}`).exec(fonte);
  if (!bloco) throw new Error(`tipo ${nome} não encontrado`);
  return new Set([...bloco[1].matchAll(/^\s{2}(\w+)\??:/gmu)].map((m) => m[1]));
}

/** Nomes de propriedade no primeiro nível do bloco `properties` de um schema. */
function chavesDoSchema(fonte: string, constante: string): Set<string> {
  const inicio = fonte.indexOf(`const ${constante} = {`);
  if (inicio < 0) throw new Error(`schema ${constante} não encontrado`);
  const marcador = "properties: {";
  const abre = fonte.indexOf(marcador, inicio);
  if (abre < 0) throw new Error(`schema ${constante} sem properties`);
  let profundidade = 1;
  let fim = -1;
  const resto = fonte.slice(abre + marcador.length);
  for (let i = 0; i < resto.length; i += 1) {
    if (resto[i] === "{") profundidade += 1;
    else if (resto[i] === "}") {
      profundidade -= 1;
      if (profundidade === 0) { fim = i; break; }
    }
  }
  const bloco = resto.slice(0, fim);
  const nomes = new Set<string>();
  for (const m of bloco.matchAll(/([\w'"-]+)\s*:/gu)) {
    const antes = bloco.slice(0, m.index);
    const aberto = (antes.match(/\{/gu) ?? []).length - (antes.match(/\}/gu) ?? []).length;
    if (aberto === 0) nomes.add(m[1].replace(/['"]/gu, ""));
  }
  return nomes;
}

const dto = readFileSync(resolve(process.cwd(), "src/services/dashboard.service.ts"), "utf8");
const schema = readFileSync(
  resolve(process.cwd(), "backend/api/src/plugins/public-dashboard.ts"),
  "utf8",
);

const PARES: Array<[string, string]> = [
  ["DashboardJourneyStageDto", "journeyStageSchema"],
  ["DashboardMetricDto", "metricSchema"],
  ["DashboardAttentionItemDto", "attentionSchema"],
  ["DashboardFinanceOverviewDto", "financeOverviewSchema"],
  ["DashboardServiceOverviewDto", "serviceOverviewSchema"],
  ["DashboardOperationOverviewDto", "operationOverviewSchema"],
];

describe("o que o painel espera e o que a API publica", () => {
  it.each(PARES)("%s não pede nada que %s deixe de declarar", (tipo, constante) => {
    const esperado = chavesDoTipo(dto, tipo);
    const publicado = chavesDoSchema(schema, constante);
    const ausentes = [...esperado].filter((chave) => !publicado.has(chave));

    expect(ausentes, `${tipo} espera campos que a resposta não traz`).toEqual([]);
  });

  it("comparou tipos de verdade, para um casamento vazio não passar", () => {
    // Todo par tem de extrair algo dos dois lados: um tipo que o extrator não
    // consegue ler compararia um conjunto vazio e passaria sem olhar nada.
    // O limiar é 2 porque DashboardOperationOverviewDto tem exatamente dois
    // campos de verdade — `tasks` e `enabledOptionalModules`.
    for (const [tipo, constante] of PARES) {
      expect(chavesDoTipo(dto, tipo).size, `${tipo} não foi lido`).toBeGreaterThanOrEqual(2);
      expect(chavesDoSchema(schema, constante).size, `${constante} não foi lido`).toBeGreaterThanOrEqual(2);
    }
    // E ao menos um par precisa ser grande, senão o extrator está truncando.
    expect(chavesDoTipo(dto, "DashboardAttentionItemDto").size).toBeGreaterThan(8);
    // O campo que originou este teste.
    expect(chavesDoTipo(dto, "DashboardJourneyStageDto")).toContain("basis");
    expect(chavesDoSchema(schema, "journeyStageSchema")).toContain("basis");
  });
});
