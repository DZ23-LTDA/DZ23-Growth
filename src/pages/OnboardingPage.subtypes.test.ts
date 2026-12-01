import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { BRANCH_SUBTYPES, BUSINESS_SUBTYPES } from "../../backend/shared/src/business-branch";

/*
 * F1-FIX3 item 8: a tabela de subtipos por ramo tem UMA fonte (backend/shared/src/business-branch.ts).
 * O OnboardingPage importa dela pelo mesmo caminho relativo que já usa para o CNPJ e só acrescenta
 * os textos de cada subtipo; não repete quais subtipos cada ramo tem.
 */
const source = readFileSync(resolve(process.cwd(), "src/pages/OnboardingPage.tsx"), "utf8");

describe("OnboardingPage usa BRANCH_SUBTYPES do backend/shared (F1-FIX3 item 8)", () => {
  it("importa BRANCH_SUBTYPES de ../../backend/shared/src/business-branch", () => {
    expect(source).toMatch(/import \{[^}]*\bBRANCH_SUBTYPES\b[^}]*\} from "\.\.\/\.\.\/backend\/shared\/src\/business-branch";/u);
  });

  it("não declara de novo quais subtipos cada ramo tem (nenhum `id: \"<subtipo>\"` na tela)", () => {
    for (const subtype of BUSINESS_SUBTYPES) {
      expect(source, subtype).not.toContain(`id: "${subtype}"`);
    }
  });

  it("a tabela compartilhada cobre todos os subtipos, cada um num ramo só; misto não tem", () => {
    const all = Object.values(BRANCH_SUBTYPES).flat();
    expect([...all].sort()).toEqual([...BUSINESS_SUBTYPES].sort());
    expect(new Set(all).size).toBe(all.length);
    expect(BRANCH_SUBTYPES.misto).toEqual([]);
  });
});
