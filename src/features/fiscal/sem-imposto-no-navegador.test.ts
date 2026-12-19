import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * F4-L1 (REQ-F4-031, REQ-F4-050, REQ-F4-070; adendo DEC-69 §5) — o navegador não monta nota fiscal nem calcula imposto.
 *
 * O caminho antigo montava o payload cru da Focus NFe no navegador (`buildFocusSalePayload`, `buildFocusServicePayload`,
 * `buildFocusTransportPayload`), lia CFOP e CST/CSOSN do cadastro do produto (`skillFields`) e mandava tudo para
 * `POST /api/fiscal/documents`. Agora o servidor monta o documento a partir da operação de origem e do cálculo do motor
 * (`/api/fiscal/v2/*`); a tela só mostra o que o servidor devolveu e manda a confirmação da prévia.
 *
 * Esta varredura passa por TODO arquivo de produção de `src/` (inclusive `src/features/fiscal/{transport,telecom,gas,dce}`)
 * e falha se achar:
 *   1. montagem de payload fiscal (chaves do payload da Focus/SEFAZ ou os montadores antigos);
 *   2. chamada às rotas antigas de escrita (`/api/fiscal/documents`, `/api/fiscal/certificate`, sem `/v2`);
 *   3. leitura de `skillFields.cfop`/`csosn`/`cst` (o código fiscal vem da regra de operação, no servidor);
 *   4. conta com alíquota/imposto (`*` ou `/` com um nome de imposto ou de alíquota de um dos lados).
 * Exceções explícitas e mínimas no fim (só formatação de valor que veio do servidor).
 */

const ROOT = join(__dirname, "..", "..");

function productionFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name === "test" && dir === ROOT) continue;
      if (name === "__tests__" || name === "mocks") continue;
      productionFiles(path, out);
      continue;
    }
    if (!/\.(ts|tsx)$/u.test(name)) continue;
    if (/\.(test|spec)\.(ts|tsx)$/u.test(name) || name.endsWith(".d.ts") || /^test-utils\.tsx?$/u.test(name) || /-test-support\.tsx?$/u.test(name)) continue;
    out.push(path);
  }
  return out;
}

/** Tira os comentários (texto explicativo não é código). Os textos entre aspas ficam: rota e chave de payload moram neles. */
function withoutComments(source: string): string {
  let out = "";
  let index = 0;
  let quote: string | null = null;
  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1];
    if (quote) {
      out += char;
      if (char === "\\") { out += next ?? ""; index += 2; continue; }
      if (char === quote || (char === "\n" && quote !== "`")) quote = null;
      index += 1;
      continue;
    }
    if (char === "/" && next === "/") { while (index < source.length && source[index] !== "\n") index += 1; continue; }
    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      const block = source.slice(index, end < 0 ? source.length : end + 2);
      out += block.replace(/[^\n]/gu, " ");
      index = end < 0 ? source.length : end + 2;
      continue;
    }
    if (char === "\"" || char === "'" || char === "`") quote = char;
    out += char;
    index += 1;
  }
  return out;
}

/**
 * Só o código: sem comentários e com o conteúdo dos textos apagado (conta não mora em texto; caminho de import sai). Nos
 * textos com crase, o que está dentro de `${...}` é código e fica.
 */
function codeOnly(source: string): string {
  const text = withoutComments(source);
  let out = "";
  const stack: Array<"tpl" | number> = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    const top = stack[stack.length - 1];
    if (top === "tpl") {
      if (char === "\\") { out += "  "; index += 2; continue; }
      if (char === "`") { out += char; stack.pop(); index += 1; continue; }
      if (char === "$" && text[index + 1] === "{") { out += "${"; stack.push(0); index += 2; continue; }
      out += char === "\n" ? "\n" : " ";
      index += 1;
      continue;
    }
    if (char === "\"" || char === "'") {
      out += char;
      index += 1;
      while (index < text.length && text[index] !== char && text[index] !== "\n") {
        if (text[index] === "\\") { out += " "; index += 1; }
        out += " ";
        index += 1;
      }
      if (index < text.length && text[index] === char) { out += char; index += 1; }
      continue;
    }
    if (char === "`") { out += char; stack.push("tpl"); index += 1; continue; }
    if (char === "/" && startsRegex(out)) {
      // Literal de expressão regular (`/^CST do IPI/u`): o conteúdo não é conta.
      out += char;
      index += 1;
      let inClass = false;
      while (index < text.length && text[index] !== "\n" && (inClass || text[index] !== "/")) {
        if (text[index] === "\\") { out += " "; index += 1; }
        else if (text[index] === "[") inClass = true;
        else if (text[index] === "]") inClass = false;
        out += " ";
        index += 1;
      }
      if (index < text.length && text[index] === "/") { out += "/"; index += 1; }
      while (index < text.length && /[a-z]/u.test(text[index]!)) { out += " "; index += 1; }
      continue;
    }
    if (typeof top === "number") {
      if (char === "{") stack[stack.length - 1] = top + 1;
      if (char === "}") {
        if (top === 0) { stack.pop(); out += char; index += 1; continue; }
        stack[stack.length - 1] = top - 1;
      }
    }
    out += char;
    index += 1;
  }
  return out;
}

const PAYLOAD_KEYS = /\b(?:natureza_operacao|cnpj_emitente|icms_situacao_tributaria|codigo_ncm|valor_servicos|item_lista_servico|codigo_tributario_municipio|optante_simples_nacional|formas_pagamento|valor_unitario_comercial|valor_total_carga|veiculo_tracao|modal_rodoviario|infNFe|infCte|infMDFe|infNFCom|infNFGas|infDCe|infDPS|infCTeOS|buildFocus\w*Payload)\b/u;
const OLD_WRITE_ROUTES = /["'`]\/api\/fiscal\/(?:documents|certificate)(?![\w-])/u;
const SKILL_FISCAL_READ = /\bskillFields\b[^;\n]*?(?:\.|\[\s*["'`])(?:cfop|csosn|cst)\b/u;
/** FIX-O9 (26): `const { cfop } = x.skillFields` (desestruturação) também é ler o código fiscal no navegador. */
const SKILL_FISCAL_DESTRUCTURE = /\{[^}]*\b(?:cfop|csosn|cst)\b[^}]*\}\s*=\s*[^;\n]*\bskillFields\b/u;
const FISCAL_CODE_READ = /\.\s*(?:cfop|csosn|cst)\b|\[\s*["'`](?:cfop|csosn|cst)["'`]\s*\]/u;
const TAX_WORDS = new Set(["aliquota", "aliquot", "ppm", "icms", "ibs", "cbs", "cofins", "pis", "ipi", "iss", "imposto", "tributo", "tax"]);

/** Partes de um identificador (`ratePpm` → rate, ppm; `icms_valor` → icms, valor). */
function words(identifier: string): string[] {
  return identifier.split(/[._$]+|(?<=[a-z0-9])(?=[A-Z])/u).map((part) => part.toLowerCase()).filter(Boolean);
}

const OPERAND = String.raw`(?:[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*|\d[\d_]*(?:\.\d+)?)`;
/** `a * b` e `a / b` (um parêntese entre o nome e o operador é aceito); `/>` do JSX e `**`, `*=`, `/=` não são conta. */
const BINARY = new RegExp(String.raw`(?<![\w$.])(?=(${OPERAND})\s*\)?\s*([*/])(?![*/=>])\s*\(?\s*(${OPERAND}))`, "gu");

/** Contas com imposto/alíquota numa linha de código (`*` ou `/` com nome de imposto ou de alíquota de um dos lados). */
function taxArithmetic(line: string): string[] {
  const found: string[] = [];
  for (const match of line.matchAll(BINARY)) {
    const [left, operator, right] = [match[1]!, match[2]!, match[3]!];
    if ([left, right].some((operand) => words(operand).some((word) => TAX_WORDS.has(word)))) found.push(`${left} ${operator} ${right}`);
  }
  return found;
}

/** Um `/` abre expressão regular (e não é divisão) quando vem no começo ou depois de operador, abertura ou palavra-chave. */
function startsRegex(before: string): boolean {
  const trimmed = before.replace(/\s+$/u, "");
  if (trimmed === "") return true;
  if (/[(,=:[!&|?{};+\-*%<>~^]$/u.test(trimmed)) return true;
  return /\b(?:return|typeof|case|in|of|delete|void|throw|new|yield|await)$/u.test(trimmed);
}

/** Exceções explícitas: arquivo e a expressão exata. Só formatação de valor que JÁ veio calculado do servidor. */
const ALLOWED_TAX_ARITHMETIC: ReadonlyArray<{ file: string; expression: string; why: string }> = [
  { file: "src/features/fiscal/issue/issue-labels.ts", expression: "ppm / 10_000", why: "percentFromPpm: mostra em % a alíquota em ppm que o servidor devolveu" },
  { file: "src/features/fiscal/reforma/format.ts", expression: "ppm / 10_000", why: "formata em % a alíquota em ppm devolvida pelo simulador do servidor" },
  // Junção F5 O7: não é imposto — é o percentual de cada parcela da condição de pagamento do pedido de compra (F5-F1), em ppm do servidor.
  { file: "src/features/purchases/OrderDetail.tsx", expression: "part.percentPpm / 10_000", why: "mostra em % a parcela da condição de pagamento (ppm do servidor); não é imposto" },
  // FIX-O7 (P-d): o formulário do pedido passou a editar as parcelas da condição de pagamento; o campo mostra o ppm em %.
  { file: "src/features/purchases/format.ts", expression: "ppm / 10_000", why: "texto do campo da parcela da condição de pagamento (ppm do servidor); não é imposto" },
  // Junção F5 O8: não é imposto — são os percentuais da curva ABC do estoque (F5-F3), em ppm calculados pelo servidor.
  { file: "src/features/inventory/indicators-format.ts", expression: "ppm / 1_000", why: "formatPpm: mostra em % (uma casa) a participação/acumulado da curva ABC que o servidor devolveu; não é imposto" },
  { file: "src/features/inventory/AbcChart.tsx", expression: "PPM / PPM", why: "geometria do gráfico ABC (altura da barra/linha a partir do ppm do servidor); não é imposto" },
  { file: "src/features/inventory/AbcChart.tsx", expression: "PPM * PLOT_H", why: "geometria do gráfico ABC (altura no desenho); não é imposto" },
];

/**
 * Exceção explícita e única às rotas antigas: a LEITURA das notas do sistema anterior (a L1 manteve `GET /api/fiscal/documents` e o
 * download dos arquivos; escrever por ali responde 410). O teste logo abaixo confere que o arquivo só chama `api.get`.
 */
const LEGACY_READ_FILES: ReadonlyArray<{ file: string; why: string }> = [
  { file: "src/features/fiscal/legacy/api.ts", why: "lista e baixa as notas do sistema anterior, só leitura (seção 'Notas do sistema anterior')" },
];
const FILES = productionFiles(ROOT).map((path) => {
  const source = readFileSync(path, "utf8");
  return { file: relative(join(ROOT, ".."), path).split(sep).join("/"), source, comments: withoutComments(source), code: codeOnly(source) };
});

function offenders(pick: (file: (typeof FILES)[number]) => string, test: (line: string, file: string) => boolean): string[] {
  return FILES.flatMap((file) => pick(file).split(/\r?\n/u).flatMap((line, index) => (test(line, file.file) ? [`${file.file}:${index + 1}: ${line.trim()}`] : [])));
}

describe("F4-L1: sem imposto no navegador", () => {
  it("varre os arquivos de produção de src, inclusive transporte, telecom, gás e DC-e", () => {
    expect(FILES.length).toBeGreaterThan(300);
    for (const folder of ["transport", "telecom", "gas", "dce"]) {
      expect(FILES.some(({ file }) => file.startsWith(`src/features/fiscal/${folder}/`)), folder).toBe(true);
    }
  });

  it("os detectores pegam o padrão antigo (prova de que a varredura não passa vazia)", () => {
    const old = [
      "const cfop = digits(fields.cfop); const fields = product?.skillFields ?? {};",
      "payload: { natureza_operacao: \"Venda\", cnpj_emitente: cnpj }",
      "await api.post(\"/api/fiscal/documents\", input)",
      "const icms = base * aliquota / 100;",
      "const valor = baseCents * item.ratePpm;",
    ];
    expect(PAYLOAD_KEYS.test(old[1]!)).toBe(true);
    expect(OLD_WRITE_ROUTES.test(old[2]!)).toBe(true);
    expect(FISCAL_CODE_READ.test(codeOnly(old[0]!))).toBe(true);
    expect(taxArithmetic(codeOnly(old[3]!))).not.toEqual([]);
    expect(taxArithmetic(codeOnly(old[4]!))).not.toEqual([]);
    expect(taxArithmetic(codeOnly("import { x } from \"../issue/issue-labels\";"))).toEqual([]);
    expect(OLD_WRITE_ROUTES.test("api.get(\"/api/fiscal/v2/documents\")")).toBe(false);
  });

  it("FIX-O9 (26): os detectores pegam as tags dos modelos novos e a desestruturação do skillFields", () => {
    for (const tag of ["infNFCom", "infNFGas", "infDCe", "infDPS", "infCTeOS"]) expect(PAYLOAD_KEYS.test(`const xml = { ${tag}: { ide } };`), tag).toBe(true);
    expect(SKILL_FISCAL_DESTRUCTURE.test("const { cfop, ncm } = product.skillFields;")).toBe(true);
    expect(SKILL_FISCAL_DESTRUCTURE.test("const { csosn: codigo } = item?.skillFields ?? {};")).toBe(true);
    expect(SKILL_FISCAL_DESTRUCTURE.test("const { ncm } = product.skillFields;")).toBe(false);
  });

  it("FIX-O9 (26): nenhuma desestruturação de cfop/csosn/cst do skillFields", () => {
    expect(offenders((file) => file.comments, (line) => SKILL_FISCAL_DESTRUCTURE.test(line))).toEqual([]);
  });

  it("nenhuma montagem de payload fiscal (chaves do payload da Focus/SEFAZ ou os montadores antigos)", () => {
    expect(offenders((file) => file.comments, (line) => PAYLOAD_KEYS.test(line))).toEqual([]);
  });

  it("nenhuma chamada às rotas antigas de escrita (/api/fiscal/documents, /api/fiscal/certificate sem /v2)", () => {
    expect(offenders((file) => file.comments, (line, file) => OLD_WRITE_ROUTES.test(line) && !LEGACY_READ_FILES.some((allowed) => allowed.file === file))).toEqual([]);
  });

  it("a única exceção às rotas antigas é a LEITURA das notas do sistema anterior: o arquivo só chama api.get", () => {
    for (const allowed of LEGACY_READ_FILES) {
      const file = FILES.find((item) => item.file === allowed.file);
      expect(file, allowed.file).toBeDefined();
      expect(OLD_WRITE_ROUTES.test(file!.comments), `${allowed.file}: ${allowed.why}`).toBe(true);
      expect(/\bapi\s*\.\s*(?:post|put|patch|delete)\b/u.test(file!.code), `${allowed.file} não pode escrever`).toBe(false);
      expect(/\bapi\s*\.\s*get\b/u.test(file!.code)).toBe(true);
    }
  });

  it("nenhuma leitura de skillFields.cfop/csosn/cst (nem por apelido do skillFields)", () => {
    expect(offenders((file) => file.comments, (line) => SKILL_FISCAL_READ.test(line))).toEqual([]);
    const aliased = FILES.filter((file) => /\bskillFields\b/u.test(file.code) && FISCAL_CODE_READ.test(file.code)).map((file) => file.file);
    expect(aliased).toEqual([]);
  });

  it("nenhuma conta com imposto ou alíquota; as exceções são só formatação do que o servidor devolveu", () => {
    const found = FILES.flatMap((file) => file.code.split(/\r?\n/u).flatMap((line, index) => taxArithmetic(line)
      .filter((expression) => !ALLOWED_TAX_ARITHMETIC.some((allowed) => allowed.file === file.file && expression === allowed.expression))
      .map((expression) => `${file.file}:${index + 1}: ${expression}`)));
    expect(found).toEqual([]);
  });

  it("as exceções existem de verdade (exceção morta sai da lista)", () => {
    for (const allowed of ALLOWED_TAX_ARITHMETIC) {
      const file = FILES.find((item) => item.file === allowed.file);
      expect(file, allowed.file).toBeDefined();
      expect(file!.code.split(/\r?\n/u).some((line) => taxArithmetic(line).includes(allowed.expression)), allowed.file).toBe(true);
    }
  });
});
