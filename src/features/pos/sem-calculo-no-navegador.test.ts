import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * F5-D7 (plano da F5, "Regras globais"; ADR-0008 §8): o navegador do caixa NÃO soma preço × quantidade nem total. O carrinho
 * mostra a prévia do servidor (`POST /api/pos/v2/sales/preview`); a única conta local permitida é o TROCO (`troco.ts`), que o
 * servidor confere (`POS_PAYMENTS_MISMATCH` / `POS_CHANGE_INVALID`).
 *
 * Exceção declarada (uma só, com motivo): sem internet não há prévia; o total da venda OFFLINE aparece como "estimado" e é
 * recalculado pelo servidor na sincronização (ADR-0008 §2.8). A conta mora isolada em `offline/estimativa-offline.ts`, que só
 * é chamada sem conexão — e esta varredura exige que a exceção continue sendo um arquivo só.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SCANNED = [join(ROOT, "src/features/pos"), join(ROOT, "src/components/pos"), join(ROOT, "src/pages/PosPage.tsx")];
/**
 * Exceções declaradas, cada uma com o motivo:
 * - `estimativa-offline.ts`: o total ESTIMADO da venda sem internet (o servidor recalcula na sincronização);
 * - `scale-label.ts` (G-15): converte o VALOR impresso na etiqueta de preço em QUANTIDADE (valor ÷ preço do quilo, meio para o
 *   par). Não é total: o valor cobrado continua sendo o da prévia do servidor, que recalcula a linha.
 */
const ALLOWED = new Set(["src/features/pos/offline/estimativa-offline.ts", "src/components/pos/scale-label.ts"]);
/**
 * LEGADO com prazo: vazio desde a F5-L1. A aba "Avançado" deixou de somar no navegador (o total da venda suspensa e o
 * relatório por vendedor/produto/forma em reais saíram) e passou a valer a mesma regra dos outros arquivos do caixa.
 */
const LEGACY = new Set<string>([]);

const FORBIDDEN: Array<{ name: string; pattern: RegExp }> = [
  { name: "cartTotals (soma do carrinho no navegador)", pattern: /\bcartTotals\b/u },
  { name: "preço × quantidade", pattern: /[\w.]*(price|preco|valor)\w*\)?\s*\*\s*[\w.(]*(qty|quantity|quantidade)/iu },
  { name: "quantidade × preço", pattern: /[\w.]*(qty|quantity|quantidade)\w*\)?\s*\*\s*[\w.(]*(price|preco|valor)/iu },
  { name: "BigInt(quantidade) × BigInt(preço)", pattern: /BigInt\([^)]*(qty|quantity)[^)]*\)\s*\*\s*BigInt\([^)]*(price|preco)/iu },
  { name: "subtotal ou total somado no navegador", pattern: /\b(subtotal|total)\w*\s*\+=\s*/iu },
];

function filesUnder(path: string): string[] {
  if (statSync(path).isFile()) return [path];
  return readdirSync(path).flatMap((entry) => filesUnder(join(path, entry)));
}

function sourceFiles(): string[] {
  return SCANNED.flatMap(filesUnder)
    .filter((file) => /\.(ts|tsx)$/u.test(file))
    .filter((file) => !/\.test\.(ts|tsx)$/u.test(file) && !/test-utils\.tsx?$/u.test(file));
}

describe("sem cálculo no navegador do caixa (F5-D7)", () => {
  it("nenhum arquivo do caixa soma preço × quantidade nem usa cartTotals", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles()) {
      const name = relative(ROOT, file).replace(/\\/gu, "/");
      if (ALLOWED.has(name) || LEGACY.has(name)) continue;
      const lines = readFileSync(file, "utf8").split(/\r?\n/u);
      lines.forEach((line, index) => {
        if (/^\s*(\/\/|\*|\/\*)/u.test(line)) return;
        for (const rule of FORBIDDEN) {
          if (rule.pattern.test(line)) offenders.push(`${name}:${index + 1} — ${rule.name}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it("a varredura cobre a página e a pasta inteira (inclusive offline/)", () => {
    const names = sourceFiles().map((file) => relative(ROOT, file).replace(/\\/gu, "/"));
    expect(names).toContain("src/pages/PosPage.tsx");
    expect(names).toContain("src/features/pos/SaleScreen.tsx");
    expect(names).toContain("src/features/pos/offline/offline-queue.ts");
  });

  it("G-15: a varredura também cobre src/components/pos (leitor, etiqueta, comprovante)", () => {
    const names = sourceFiles().map((file) => relative(ROOT, file).replace(/\\/gu, "/"));
    expect(names).toContain("src/components/pos/PosProductPicker.tsx");
    expect(names).toContain("src/components/pos/scale-label.ts");
    expect(names).toContain("src/components/pos/PosAdvancedTab.tsx");
    expect(readFileSync(join(ROOT, "src/components/pos/PosProductPicker.tsx"), "utf8")).not.toMatch(/\bcartTotals\b/u);
  });

  it("F5-L1: o legado com prazo acabou — a aba Avançado entra na varredura como qualquer arquivo do caixa", () => {
    expect([...LEGACY]).toEqual([]);
    const advanced = readFileSync(join(ROOT, "src/components/pos/PosAdvancedTab.tsx"), "utf8");
    expect(advanced).not.toMatch(/function ReportsPanel/u);
    expect(advanced).not.toMatch(/i\.unitPrice \* i\.quantity/u);
    // FIX-O9 G-03: a retirada não ficou sem substituto — a aba leva aos relatórios do servidor (mapeamento no README da FIX-O9-D).
    expect(advanced).toMatch(/<PosReportsShortcut \/>/u);
    // F5-R1: e o relatório de vendas do caixa vindo do servidor (totais, cancelamentos, forma de pagamento, vendedor, produto, CSV).
    // FIX-R1 G-09: tolerante à formatação (quebra de linha, outra prop), mas exige o turno atual passado ao painel.
    expect(advanced).toMatch(/<PosSalesReportPanel\b[^>]*\bcurrentShiftId=\{currentShiftId\}[^>]*\/>/su);
  });

  it("F5-R1: o painel do relatório do caixa está na varredura e lê do servidor (nenhuma soma local)", () => {
    const names = sourceFiles().map((file) => relative(ROOT, file).replace(/\\/gu, "/"));
    expect(names).toContain("src/features/pos/PosSalesReportPanel.tsx");
    expect(names).toContain("src/features/pos/reports-api.ts");
    const panel = readFileSync(join(ROOT, "src/features/pos/PosSalesReportPanel.tsx"), "utf8");
    expect(panel).toMatch(/getPosSalesReport/u);
    expect(panel).not.toMatch(/\.reduce\(/u);
  });

  it("as exceções continuam sendo só as duas declaradas, e existem", () => {
    expect([...ALLOWED]).toEqual(["src/features/pos/offline/estimativa-offline.ts", "src/components/pos/scale-label.ts"]);
    for (const name of ALLOWED) expect(statSync(join(ROOT, name)).isFile()).toBe(true);
  });

  it("a regra pega o que o PDV antigo fazia (prova de que a varredura morde)", () => {
    const antigo = [
      "const totals = cartTotals({ items: cart, discount, payments });",
      "const line = item.unitPrice * item.quantity;",
      "subtotal += line;",
      "const cents = BigInt(item.qtyMilli) * BigInt(item.priceCents);",
    ];
    for (const line of antigo) expect(FORBIDDEN.some((rule) => rule.pattern.test(line)), line).toBe(true);
    expect(FORBIDDEN.some((rule) => rule.pattern.test("const changeCents = paidCents - totalCents;"))).toBe(false);
  });
});
