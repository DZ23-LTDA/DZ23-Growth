import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { checkoutHref } from "@/features/billing/checkoutEligibility";
import { BillingUnavailableNotice } from "@/features/billing/BillingUnavailableNotice";

const source = (file: string) => readFileSync(resolve(process.cwd(), file), "utf8");

/** D6b item 4 — o Starter respeita o ciclo escolhido (não manda sempre mensal). */
describe("link do checkout respeita o ciclo em todos os planos", () => {
  it.each(["monthly", "sixMonth", "yearly"] as const)("Starter no ciclo %s", (cycle) => {
    expect(checkoutHref("starter", cycle)).toBe(`/checkout?plan=starter&cycle=${cycle}`);
    expect(checkoutHref("business", cycle)).toBe(`/checkout?plan=business&cycle=${cycle}`);
  });

  it("tabela de preços da landing e página de planos não fixam o Starter em mensal", () => {
    // Os CTAs do topo da landing (sem ciclo escolhido) seguem no mensal, o padrão.
    // O que não pode é o card do Starter ignorar o ciclo que o cliente escolheu.
    // F1-B5: a tabela de planos saiu da landing para o componente usado também por /precos.
    const landing = source("src/components/marketing/PricingSection.tsx");
    expect(landing).not.toMatch(/if \(planId === "starter"\) return "\/checkout/u);
    expect(landing).toMatch(/function planCtaHref[\s\S]{0,120}checkoutHref\(planId, cycle\)/u);
    const plans = source("src/pages/PlansPage.tsx");
    expect(plans).not.toMatch(/plan=starter&cycle=monthly/u);
    expect(plans).toMatch(/navigate\(checkoutHref\(planId, cycle\)\)/u);
  });
});

/** D6b item 8 — a resposta rápida de exemplo não carrega preço escrito à mão. */
describe("whatsappStore sem preço literal", () => {
  it("nenhum R$ escrito à mão nas respostas rápidas de exemplo", () => {
    expect(source("src/stores/whatsappStore.ts")).not.toMatch(/R\$\s*\d/u);
  });
});

/** Auditoria DeepSeek — o aviso de indisponível anuncia só o texto, não o contêiner com botões. */
describe("BillingUnavailableNotice acessível", () => {
  it("o status é o parágrafo; botão e links ficam fora da região anunciada", () => {
    render(<BillingUnavailableNotice onRetry={vi.fn()} />);
    const status = screen.getByRole("status");
    expect(status.tagName).toBe("P");
    expect(status).toHaveTextContent(/Não conseguimos carregar os planos/u);
    expect(status.querySelector("button, a")).toBeNull();
    expect(screen.getByRole("button", { name: /Tentar de novo/u }).closest("[role=status]")).toBeNull();
  });
});
