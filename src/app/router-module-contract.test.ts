import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const routerSource = readFileSync(resolve(process.cwd(), "src/app/router.tsx"), "utf8");

describe("router workspace module contract", () => {
  it.each([
    ["finance", "finance.view"],
    ["inventory", "inventory.view"],
    ["pos", "pos.view"],
  ])("guards %s before rendering its module-backed page", (moduleId, permission) => {
    const route = routerSource
      .split("\n")
      .find((line) => line.includes(`migratedProtectedRoute("${moduleId}"`));

    expect(route).toBeDefined();
    expect(route).toContain(`module: "${moduleId}"`);
    expect(route).toContain(`permission: "${permission}"`);
  });

  it("não registra rotas de segmento nem de módulos que saíram do produto", () => {
    expect(routerSource).not.toMatch(/dashboard\/segmentos|dashboard\/credito|dashboard\/ordens-servico/);
  });
});
