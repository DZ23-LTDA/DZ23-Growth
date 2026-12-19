import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * F5-L1 (REQ-F5-114, 054, 105, 123): varredura do corte do caminho antigo. Falha se o código (testes fora) voltar a usar:
 *   - o pedido de compra em JSON (`purchasesStore`, `purchasesService`/`usePurchases`), a escrita antiga de compras e agenda;
 *   - a soma do carrinho no navegador (`cartTotals`) e o interruptor manual de "modo offline" do PDV antigo (`offlineMode`,
 *     `setOfflineMode`, o store zustand `usePosStore` persistido no aparelho) — a fila offline é a do IndexedDB (D6);
 *   - as rotas antigas de ESCRITA do PDV e do estoque (`/api/pos/sales/finalize`, `/api/pos/registers/*`, `POST
 *     /api/pos/cash-movements`, cancelamento antigo e `POST /api/inventory/movements`), que respondem 410 com o caminho novo;
 *   - a agenda antiga na Visão geral e na Sofia (G-28: `useCalendar`);
 * e varre `backend/api/src/fiscal-focus` por escrita de estoque (a importação de produtos da NF-e da F2-I2 só cadastra).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SELF = "src/features/legacy/sem-legado-f5.test.ts";

function filesUnder(path: string): string[] {
  if (!existsSync(path)) return [];
  if (statSync(path).isFile()) return [path];
  return readdirSync(path).flatMap((entry) => filesUnder(join(path, entry)));
}

function sourceFiles(base: string): Array<{ name: string; lines: string[] }> {
  return filesUnder(join(ROOT, base))
    .filter((file) => /\.(ts|tsx)$/u.test(file))
    .filter((file) => !/\.test\.(ts|tsx)$/u.test(file) && !/test-utils\.tsx?$/u.test(file) && !/[\\/]test[\\/]/u.test(file))
    .map((file) => ({ name: relative(ROOT, file).replace(/\\/gu, "/"), lines: readFileSync(file, "utf8").split(/\r?\n/u) }));
}

const isComment = (line: string) => /^\s*(\/\/|\*|\/\*)/u.test(line);

function offenders(base: string, rules: Array<{ name: string; pattern: RegExp }>, only?: (name: string) => boolean): string[] {
  const found: string[] = [];
  for (const file of sourceFiles(base)) {
    if (file.name === SELF || (only && !only(file.name))) continue;
    file.lines.forEach((line, index) => {
      if (isComment(line)) return;
      for (const rule of rules) if (rule.pattern.test(line)) found.push(`${file.name}:${index + 1} — ${rule.name}: ${line.trim()}`);
    });
  }
  return found;
}

const FRONT_RULES: Array<{ name: string; pattern: RegExp }> = [
  { name: "pedido de compra em JSON (purchasesStore)", pattern: /\bpurchasesStore\b|\busePurchasesStore\b/u },
  { name: "cliente antigo de compras (purchasesService/usePurchases)", pattern: /\bpurchasesService\b|\busePurchases(Hooks)?\b/u },
  { name: "soma do carrinho no navegador (cartTotals)", pattern: /\bcartTotals\b/u },
  { name: "store zustand do PDV antigo (usePosStore)", pattern: /\busePosStore\b/u },
  { name: "venda pela rota antiga", pattern: /["'`]\/api\/pos\/sales\/finalize["'`]/u },
  { name: "caixa pela rota antiga", pattern: /\/api\/pos\/registers\//u },
  { name: "sangria/suprimento pela rota antiga", pattern: /api\.post\(\s*["'`]\/api\/pos\/cash-movements["'`]/u },
  { name: "cancelamento de venda pela rota antiga", pattern: /\/api\/pos\/sales\/\$\{[^}]+\}\/cancel/u },
  { name: "movimento de estoque pela rota antiga", pattern: /api\.post\(\s*["'`]\/api\/inventory\/movements["'`]/u },
];

const POS_PATHS = (name: string) =>
  name.startsWith("src/features/pos/") || name.startsWith("src/components/pos/") || name === "src/pages/PosPage.tsx"
  || name === "src/services/pos.service.ts" || name === "src/services/hooks/usePos.ts" || name === "src/stores/posStore.ts"
  || name === "src/components/layout/Topbar.tsx";

describe("F5-L1: sem o caminho antigo no front", () => {
  it("nenhum arquivo de src/ usa compras em JSON, cartTotals, o store do PDV antigo ou as rotas antigas de escrita", () => {
    expect(offenders("src", FRONT_RULES)).toEqual([]);
  });

  it("o PDV não tem mais o interruptor manual de modo offline (offlineMode/setOfflineMode)", () => {
    expect(offenders("src", [{ name: "modo offline manual do PDV antigo", pattern: /\b(setOfflineMode|offlineMode|getOfflineMode|usePosOfflineMode|useSetOfflineMode)\b/u }], POS_PATHS)).toEqual([]);
  });

  it("os arquivos do legado saíram (com varredura de zero uso)", () => {
    expect(existsSync(join(ROOT, "src/stores/purchasesStore.ts"))).toBe(false);
    expect(existsSync(join(ROOT, "src/services/purchases.service.ts"))).toBe(false);
    expect(readFileSync(join(ROOT, "src/lib/money.ts"), "utf8")).not.toMatch(/\bcartTotals\b/u);
  });

  it("G-28: Visão geral e Sofia leem a agenda nova (useAppointments), não a antiga (useCalendar)", () => {
    for (const name of ["src/components/dashboard/OperationalOverview.tsx", "src/pages/SofiaAiPage.tsx"]) {
      const text = readFileSync(join(ROOT, name), "utf8");
      expect(text, name).not.toMatch(/\buseCalendar\b/u);
      expect(text, name).toMatch(/\buseAppointments\b/u);
    }
  });

  it("a varredura morde (o que o caminho antigo fazia é pego)", () => {
    const antigo = [
      'import { usePurchasesStore } from "@/stores/purchasesStore";',
      "const totals = cartTotals({ items: cart, discount, payments });",
      'return unwrap<Sale>(await api.post("/api/pos/sales/finalize", payload));',
      'await api.post("/api/pos/registers/open", { operator });',
      'await api.post(`/api/pos/registers/${id}/close`, payload);',
      'await api.post("/api/pos/cash-movements", input);',
      "await api.post(`/api/pos/sales/${encodeURIComponent(input.id)}/cancel`, body);",
      'await api.post("/api/inventory/movements", body);',
      "if (usePosStore.getState().offlineMode) return null;",
    ];
    for (const line of antigo) expect(FRONT_RULES.some((rule) => rule.pattern.test(line)) || /offlineMode/u.test(line), line).toBe(true);
    // A leitura antiga continua permitida ("Registros do sistema anterior").
    expect(FRONT_RULES.some((rule) => rule.pattern.test('return `/api/inventory/movements?${params.toString()}`;'))).toBe(false);
    expect(FRONT_RULES.some((rule) => rule.pattern.test('await api.get("/api/pos/cash-movements")'))).toBe(false);
  });
});

describe("F5-L1: a importação de produtos da NF-e (F2-I2) não grava estoque", () => {
  const RULES: Array<{ name: string; pattern: RegExp }> = [
    { name: "escrita no razão/saldo antigo", pattern: /\b(INSERT\s+INTO|UPDATE)\s+(public\.)?inventory_stock_(movements|balances)\b/iu },
    { name: "tabela do razão/saldo pelo Drizzle", pattern: /\binventoryStock(Movements|Balances)\b/u },
    { name: "porta do razão de estoque", pattern: /inventory\/ledger|StockLedger(Port|Service)|\.post\(tx, scope, actorId/u },
    { name: "entrada da nota em compras (uma entrada por nota)", pattern: /purchases\/xml-entry\/xml-entry\.repository|importacao_produtos/u },
  ];

  it("backend/api/src/fiscal-focus não escreve estoque, saldo nem a entrada da nota", () => {
    const files = sourceFiles("backend/api/src/fiscal-focus");
    expect(files.length).toBeGreaterThan(5);
    expect(offenders("backend/api/src/fiscal-focus", RULES)).toEqual([]);
  });

  it("a varredura do fiscal-focus morde", () => {
    for (const line of [
      "INSERT INTO inventory_stock_movements (id) VALUES ($1)",
      "UPDATE public.inventory_stock_balances SET quantity = 1",
      "import { PostgresStockLedgerRepository, StockLedgerService } from '../inventory/ledger/index.js';",
      "await this.stock.ledger.post(tx, scope, actorId, requests);",
    ]) expect(RULES.some((rule) => rule.pattern.test(line)), line).toBe(true);
  });
});
