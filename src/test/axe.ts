/**
 * F1-B2 — checagem de acessibilidade com axe-core dentro dos testes de componente (jsdom).
 *
 * Roda só as regras marcadas `wcag2a` e `wcag2aa`. A regra `color-contrast` fica DESLIGADA aqui: no
 * jsdom não há layout nem CSS aplicado (`css: false` no vitest) e ela tenta usar `<canvas>`, que o
 * jsdom não implementa (o erro iria para o stderr e derrubaria `npm test`, que exige 0 avisos).
 * Contraste é garantido pelos tokens (`src/design/tokens.contrast.test.ts`, B1) e pelo axe do
 * Playwright no navegador de verdade (`e2e/a11y.spec.ts`).
 */
import axe from "axe-core";
import { expect } from "vitest";

export async function expectNoAxeViolations(container: Element): Promise<void> {
  const result = await axe.run(container, {
    runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] },
    rules: { "color-contrast": { enabled: false } },
  });
  const resumo = result.violations.map(
    (v) => `${v.id} (${v.impact ?? "?"}): ${v.help} → ${v.nodes.map((n) => n.html).join(" | ")}`,
  );
  expect(resumo, "violações de acessibilidade (axe)").toEqual([]);
}
