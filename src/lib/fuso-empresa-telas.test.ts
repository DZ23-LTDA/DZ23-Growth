import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

/*
 * FUSO-TELAS (R-F6-31): VIGIA do dia de negócio nas telas. O dia que a tela mostra, sugere, filtra ou manda é o da EMPRESA ativa
 * (`useBusinessDay`, `useBusinessDayField`, `useSeedDays`, `hojeNoFuso(fusoDaEmpresa)`), nunca o de Brasília escrito no código nem
 * o do computador da pessoa. Esta varredura lê o código de produção de `src/` (nunca comentário) e reprova uso novo de dia fixo.
 *
 * Quatro regras:
 *   fuso-fixo        o texto "America/Sao_Paulo" ou um instante terminado em -03:00 escrito no código
 *   hoje-brasilia    `hojeLocal`, `diasDepoisLocal` ou `FUSO_PADRAO` (o "hoje" fixo de Brasília) sendo usados
 *   dia-do-computador  `new Date().toISOString().slice(…)` (dia em UTC), `getFullYear/getMonth/getDate/getDay` (calendário do
 *                    computador) e `Intl.DateTimeFormat` sem `timeZone` (fuso do computador)
 *   instante-sem-fuso  `toLocaleString/toLocaleDateString/toLocaleTimeString` de uma data sem `timeZone` (`new Date(x)` ou variável que recebeu
 *                    uma), `getHours/getMinutes/getSeconds/setHours`, e desvio escrito à mão (3 horas em milissegundos). FUSO-3: os três
 *                    últimos entraram porque a trilha de auditoria e a saudação do Início escapavam da varredura
 *
 * A lista de exceções é FECHADA: cada linha tem arquivo, regra e o motivo. Linha que não acha mais o uso, ou uso fora da lista,
 * reprova. Testes e dados de teste (`*.test.*`, `test-utils*`, `test-fixtures*`, `src/test/**`) ficam de fora.
 */
const ROOT = join(__dirname, "..", "..");

type Regra = "fuso-fixo" | "hoje-brasilia" | "dia-do-computador" | "instante-sem-fuso";

/**
 * arquivo (relativo à raiz) → regra → motivo. FUSO-3: só fica aqui o que é regra de OUTRO fuso (o leiaute fiscal, a pessoa, a hora antiga da
 * agenda dita pelo nome), a definição do padrão do produto e a lista de fusos para escolher. Tela que mostra dia ou hora usa
 * `formatInstant(instante, fuso)` de `src/lib/instante.ts`; não entra aqui.
 */
const EXCECOES: Readonly<Record<string, Readonly<Partial<Record<Regra, string>>>>> = {
  // --- regra de outro fuso ---
  "src/features/fiscal/transport/CloseManifestDialog.tsx": { "hoje-brasilia": "Encerramento do MDF-e: `dtEnc` é a data de Brasília; o servidor recusa dia futuro contando por Brasília (`brasiliaDate`). Em Noronha, das 0h à 1h, o dia da empresa seria recusado." },
  "src/features/appointments/api.ts": { "hoje-brasilia": "`brasiliaRange`: a agenda mostrava Brasília até a FUSO-3; fora de Brasília essa hora continua na tela, escrita \"em Brasília\", ao lado da hora da empresa." },
  "src/features/appointments/AgendaZoneNotice.tsx": { "hoje-brasilia": "Aviso da troca de relógio da agenda: compara a hora da empresa com a de Brasília, que era a mostrada antes." },
  "src/components/inbox/QueueZoneNotice.tsx": { "hoje-brasilia": "Aviso das filas de atendimento gravadas em Brasília (FIX-F6-FINAL): compara com o fuso padrão para achar as filas e dizer a diferença." },
  "src/stores/profileStore.ts": { "fuso-fixo": "Preferência de fuso da PESSOA (Minha conta), não da empresa: nenhuma tela usa para dia ou hora de negócio." },
  // --- definição do padrão do produto (o mesmo do servidor para empresa sem fuso gravado) ---
  "src/lib/date-br.ts": {
    "fuso-fixo": "Define `FUSO_PADRAO`, o padrão do produto (ADR-0002), num lugar só.",
    "hoje-brasilia": "Define `FUSO_PADRAO`, `hojeLocal` e `diasDepoisLocal`; nenhuma tela usa os dois últimos (só testes).",
    "dia-do-computador": "`chaveDoMes` e `diasDepoisLocal` fazem conta de calendário sobre uma data já escolhida; nenhuma tela as usa para o dia de hoje.",
  },
  "src/lib/instante.ts": { "hoje-brasilia": "O formatador único: com o fuso ainda não lido escreve a hora de Brasília e DIZ \"(horário de Brasília)\"." },
  "src/contexts/company-zone.ts": { "hoje-brasilia": "Fora do provedor (tela pública, sem empresa) vale o padrão do produto." },
  "src/hooks/useBusinessDay.ts": { "hoje-brasilia": "Sem empresa ativa (tela fora do provedor de empresa) vale o padrão do produto, o mesmo do servidor para empresa sem fuso gravado." },
  // --- escolha do fuso ---
  "src/pages/SettingsPage.tsx": { "fuso-fixo": "O campo onde a pessoa ESCOLHE o fuso da empresa: valor mostrado quando ela ainda não tem fuso gravado." },
  "src/pages/settings/business-timezones.ts": { "fuso-fixo": "Lista de fusos que a pessoa pode escolher para a empresa." },
};
function arquivosDeProducao(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === "test" ? [] : arquivosDeProducao(full);
    if (!/\.(ts|tsx)$/u.test(name) || /\.test\.(ts|tsx)$|\.d\.ts$/u.test(name)) return [];
    return /(^|-)test-(utils|fixtures|support)/u.test(name) || /-test-support\.ts$/u.test(name) ? [] : [full];
  });
}

function temTimeZone(node: ts.Expression | undefined): boolean {
  if (!node || !ts.isObjectLiteralExpression(node)) return false;
  return node.properties.some((prop) => (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) && prop.name.getText() === "timeZone")
    || node.properties.some((prop) => ts.isSpreadAssignment(prop));
}

function ehNewDate(node: ts.Expression): node is ts.NewExpression {
  return ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Date";
}

/** `new Date(...)` direto ou num dos lados de um condicional: a variável guarda uma data. */
function contemNewDate(node: ts.Expression): boolean {
  if (ts.isConditionalExpression(node)) return contemNewDate(node.whenTrue) || contemNewDate(node.whenFalse);
  return ts.isParenthesizedExpression(node) ? contemNewDate(node.expression) : ehNewDate(node);
}

export function achadosDoArquivo(file: string, text: string): Set<Regra> {
  const regras = new Set<Regra>();
  const fonte = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const datas = new Set<string>();
  const visitar = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && contemNewDate(node.initializer)) datas.add(node.name.text);
    if (ts.isBinaryExpression(node) && /^3 \* 60 \* 60( \* 1_?000)?$/u.test(node.getText())) regras.add("instante-sem-fuso");
    const literal = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) ? node.text : null;
    if (literal !== null && (literal === "America/Sao_Paulo" || /-03:00/u.test(literal))) regras.add("fuso-fixo");
    if (ts.isIdentifier(node) && ["hojeLocal", "diasDepoisLocal", "FUSO_PADRAO", "todayInBrazil"].includes(node.text)) regras.add("hoje-brasilia");
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const alvo = node.expression;
      // Intl.DateTimeFormat(...) / new Intl.DateTimeFormat(...) sem timeZone
      if (ts.isPropertyAccessExpression(alvo) && alvo.name.text === "DateTimeFormat" && ts.isIdentifier(alvo.expression) && alvo.expression.text === "Intl"
        && !temTimeZone(node.arguments?.[1])) regras.add("dia-do-computador");
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(alvo)) {
        const nome = alvo.name.text;
        if (["getFullYear", "getMonth", "getDate", "getDay"].includes(nome)) regras.add("dia-do-computador");
        if (["getHours", "getMinutes", "getSeconds", "setHours"].includes(nome) && !node.arguments.some(ts.isObjectLiteralExpression)) regras.add("instante-sem-fuso");
        if (["slice", "substring", "split"].includes(nome) && ts.isCallExpression(alvo.expression) && ts.isPropertyAccessExpression(alvo.expression.expression)
          && alvo.expression.expression.name.text === "toISOString" && ehNewDate(alvo.expression.expression.expression) && (alvo.expression.expression.expression.arguments?.length ?? 0) === 0) {
          regras.add("dia-do-computador");
        }
        if (["toLocaleString", "toLocaleDateString", "toLocaleTimeString"].includes(nome) && !temTimeZone(node.arguments[1])
          && (nome !== "toLocaleString" || ehNewDate(alvo.expression) || (ts.isIdentifier(alvo.expression) && datas.has(alvo.expression.text)))) regras.add("instante-sem-fuso");
      }
    }
    ts.forEachChild(node, visitar);
  };
  visitar(fonte);
  return regras;
}

function achadosDoProjeto(): Map<string, Set<Regra>> {
  const achados = new Map<string, Set<Regra>>();
  for (const file of arquivosDeProducao(join(ROOT, "src"))) {
    const regras = achadosDoArquivo(file, readFileSync(file, "utf8"));
    if (regras.size > 0) achados.set(relative(ROOT, file).replaceAll("\\", "/"), regras);
  }
  return achados;
}

describe("FUSO-TELAS: vigia do dia de negócio nas telas", () => {
  const achados = achadosDoProjeto();

  it("a varredura entende as quatro regras (amostras fora do disco)", () => {
    const amostra = (codigo: string) => [...achadosDoArquivo("amostra.ts", codigo)].sort();
    expect(amostra('const a = "America/Sao_Paulo";')).toEqual(["fuso-fixo"]);
    expect(amostra("const a = `${dia}T00:00:00-03:00`;")).toEqual(["fuso-fixo"]);
    expect(amostra("const a = hojeLocal();")).toEqual(["hoje-brasilia"]);
    expect(amostra("const a = new Date().toISOString().slice(0, 10);")).toEqual(["dia-do-computador"]);
    expect(amostra("const a = new Date(base).toISOString().slice(0, 10);")).toEqual([]);
    expect(amostra("const a = d.getDate();")).toEqual(["dia-do-computador"]);
    expect(amostra('const a = new Intl.DateTimeFormat("pt-BR", { day: "2-digit" });')).toEqual(["dia-do-computador"]);
    expect(amostra("const a = Intl.DateTimeFormat().resolvedOptions();")).toEqual(["dia-do-computador"]);
    expect(amostra('const a = new Intl.DateTimeFormat("pt-BR", { timeZone: zone, day: "2-digit" });')).toEqual([]);
    expect(amostra('const a = new Date(x).toLocaleString("pt-BR");')).toEqual(["instante-sem-fuso"]);
    expect(amostra('const a = new Date(x).toLocaleString("pt-BR", { timeZone: zone });')).toEqual([]);
    expect(amostra('const d = at ? new Date(at) : null; const a = d.toLocaleString("pt-BR");')).toEqual(["instante-sem-fuso"]);
    expect(amostra('const total = 1200; const a = total.toLocaleString("pt-BR");')).toEqual([]);
    expect(amostra("const a = new Date().getHours();")).toEqual(["instante-sem-fuso"]);
    expect(amostra("const DESVIO = 3 * 60 * 60 * 1000;")).toEqual(["instante-sem-fuso"]);
    expect(amostra('// "America/Sao_Paulo" só em comentário\nconst a = 1;')).toEqual([]);
  });

  it("a varredura enxerga as telas", () => {
    expect(arquivosDeProducao(join(ROOT, "src")).map((file) => relative(ROOT, file).replaceAll("\\", "/"))).toEqual(
      expect.arrayContaining(["src/features/sales/SalesDocumentForm.tsx", "src/features/pos/PosSalesReportPanel.tsx", "src/lib/date-br.ts", "src/hooks/useBusinessDay.ts"]),
    );
  });

  it("dia fixo ou do computador só nos arquivos e regras da lista", () => {
    const encontrados = [...achados].flatMap(([arquivo, regras]) => [...regras].map((regra) => `${arquivo} :: ${regra}`)).sort();
    const permitidos = Object.entries(EXCECOES).flatMap(([arquivo, regras]) => Object.keys(regras).map((regra) => `${arquivo} :: ${regra}`)).sort();
    expect(encontrados).toEqual(permitidos);
  });

  it("toda exceção tem motivo", () => {
    for (const [arquivo, regras] of Object.entries(EXCECOES)) {
      for (const [regra, motivo] of Object.entries(regras)) expect(motivo?.trim().length ?? 0, `${arquivo} :: ${regra}`).toBeGreaterThan(15);
    }
  });
});
