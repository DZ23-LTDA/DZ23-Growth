import { expect } from "@playwright/test";
import { writeFileSync } from "node:fs";

import { test } from "./helpers/jornada";
import {
  F6_ENABLED, F6_SKIP_REASON, PLAN_NOW, assignProfile, closePeople, newCompany, openPerson, openReport, pdfText, plain, raw, record, seed, setServerClock, sheetRows, shot, zipEntries, type F6Company, type Person,
} from "./helpers/f6-aceite";

/** F6-J2 — J2-D11: a situação dos Indicadores em português na tela, no CSV, na planilha e no PDF, para cada pessoa que a vê diferente. */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, PLAN_NOW); await page.close(); });

const LABELS = ["Calculado", "Sem base no período", "Sem acesso", "Parcial pelo seu acesso", "Indisponível"];
/** Código interno: palavra minúscula sem acento com sublinhado ("sem_base", "inventory_cost"). */
const CODE = /(?<![\w./@-])[a-z]+(?:_[a-z0-9]+)+(?![\w./@-])/gu;
/** Os dois códigos sem sublinhado só valem como código quando são a célula inteira. */
const BARE = new Set(["calculado", "indisponivel"]);
const codesIn = (text: string) => [...new Set(text.match(CODE) ?? [])];

test("Indicadores: situação em português na tela e nos três arquivos", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-ind", info, ["ana", "parcial"]);
  const empty = await newCompany(probe, "f6-ind-vazia", info);
  const ids = await seed(probe, company, "principal");
  const dono = await openPerson(browser, info, company, "dono");
  await assignProfile(dono, company, "ana", "Vendas e relatórios", [{ resource: "reports", actions: ["view"] }, { resource: "sales", actions: ["view"] }]);
  await assignProfile(dono, company, "parcial", "Financeiro do CC1", [{ resource: "reports", actions: ["view"] }, { resource: "finance_receivables", actions: ["view"] }, { resource: "finance_payables", actions: ["view"] }], [ids.cc1]);
  const ana = await openPerson(browser, info, company, "ana");
  const parcial = await openPerson(browser, info, company, "parcial");
  const vazia = await openPerson(browser, info, empty, "dono");
  const found: Record<string, unknown> = {};

  const check = async (person: Person, name: string, expected: string[]) => {
    await test.step(`${name}: ${expected.join(", ")}`, async () => {
      await openReport(person.page, "indicadores", "Indicadores");
      const screen = await plain(person.page.locator("main"));
      const file = async (format: string) => {
        const answer = await raw(person, `/api/reports/library/indicadores/export?format=${format}&preset=mes_atual`);
        expect(answer.status, `${name}, ${format}`).toBe(200);
        return answer.body;
      };
      const csv = (await file("csv")).toString("utf8");
      const path = info.outputPath(`indicadores-${name}.xlsx`);
      writeFileSync(path, await file("xlsx"));
      const cells = sheetRows(zipEntries(path)).flat().filter((cell): cell is string => typeof cell === "string");
      const pdf = pdfText(await file("pdf")).replace(/\s+/gu, " ");
      const csvCells = csv.split(/\r?\n/u).flatMap((line) => line.split(";")).map((cell) => cell.replace(/^"|"$/gu, ""));
      for (const label of expected) {
        expect(screen, `${name}: tela`).toContain(label);
        expect(csvCells, `${name}: CSV`).toContain(label);
        expect(cells, `${name}: planilha`).toContain(label);
        expect(pdf, `${name}: PDF`).toContain(label);
      }
      const codes = { tela: codesIn(screen), csv: codesIn(csv), planilha: codesIn(cells.join("\n")), pdf: codesIn(pdf) };
      expect.soft(codes, `${name}: código interno à vista`).toEqual({ tela: [], csv: [], planilha: [], pdf: [] });
      expect.soft([...csvCells, ...cells].filter((cell) => BARE.has(cell)), `${name}: situação como código`).toEqual([]);
      await openReport(person.page, "indicadores", "Indicadores");
      const row = person.page.locator("main").getByText(expected.at(-1)!, { exact: true }).first();
      await row.scrollIntoViewIfNeeded();
      await shot(person, info, `indicadores-situacao-${name}`, true);
      found[name] = { rotulos: LABELS.filter((label) => screen.includes(label)), codes };
    });
  };
  await check(dono, "dona", ["Calculado"]);
  await check(ana, "so-vendas", ["Sem acesso"]);
  await check(parcial, "um-centro-de-custo", ["Sem acesso", "Parcial pelo seu acesso"]);
  await check(vazia, "empresa-vazia", ["Sem base no período"]);
  record(info, "indicadores-situacao", found);
  const close = (people: Person[], owner: F6Company) => closePeople(people, info, owner);
  await close([dono, ana, parcial], company);
  await close([vazia], empty);
});
