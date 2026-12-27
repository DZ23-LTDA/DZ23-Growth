import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  ANONYMIZATION_ERASED_ITEMS as SHARED_ERASED_ITEMS,
  CRM_STANDARD_LOST_REASONS,
} from "../../../backend/shared/src/privacy-anonymization";
import { LoseDialog } from "../crm/LoseDialog";

import { ANONYMIZATION_ERASED_ITEMS } from "./api";

/**
 * F2-FIX11 — a tela de anonimização mostra EXATAMENTE o que o servidor apaga (a lista mora em
 * `backend/shared`), e os motivos de perda que o servidor mantém na anonimização são os atalhos da
 * tela "Perdeu". Se um lado mudar sem o outro, este teste reprova.
 */

/** O plano do servidor mora junto de tipos do banco que o `tsgo` do front não conhece: carrega em tempo de teste. */
async function backendErasedItems(): Promise<readonly string[]> {
  const path = ["..", "..", "..", "backend", "api", "src", "privacy", "subject-requests", "party-anonymizer"].join("/");
  const mod = (await import(/* @vite-ignore */ path)) as { ANONYMIZATION_ERASED_ITEMS: readonly string[] };
  return mod.ANONYMIZATION_ERASED_ITEMS;
}

describe("anonimização do titular: tela = servidor", () => {
  it("a lista do que é apagado é a mesma da tela, do shared e do plano do servidor", async () => {
    expect(ANONYMIZATION_ERASED_ITEMS).toBe(SHARED_ERASED_ITEMS);
    expect([...(await backendErasedItems())]).toEqual([...ANONYMIZATION_ERASED_ITEMS]);
  });

  it("SEG-13: as conversas ficam fora da lista fixa; a resposta de cada pedido diz o que saiu delas", () => {
    expect(ANONYMIZATION_ERASED_ITEMS.join(" | ")).not.toMatch(/conversa|Sofia|Caixa de entrada/u);
  });

  it("a lista cobre funil, contratos e a cópia antiga (FIX10)", () => {
    const text = ANONYMIZATION_ERASED_ITEMS.join(" | ");
    expect(text).toMatch(/motivo de perda/u);
    expect(text).toMatch(/contratos sem cobrança/u);
    expect(text).toMatch(/contratos com cobrança/u);
    expect(text).toMatch(/cópia antiga/u);
  });

  it("F2-FIX13: a lista cobre as observações de orçamentos, vendas e pedidos, o e-mail/telefone/endereço do texto guardado e a observação dos reajustes", () => {
    const text = ANONYMIZATION_ERASED_ITEMS.join(" | ");
    expect(text).toMatch(/observações dos orçamentos/u);
    expect(text).toMatch(/observações das vendas e pedidos/u);
    expect(text).toMatch(/e-mail, telefone e endereço no texto dos contratos com cobrança/u);
    expect(text).toMatch(/observação dos reajustes/u);
  });

  it("os atalhos de motivo de perda da tela são os motivos padrão que a anonimização mantém", async () => {
    render(<LoseDialog open title="Cestas" onConfirm={vi.fn()} onCancel={vi.fn()} />);
    const shortcuts = within(await screen.findByRole("group", { name: "Motivos comuns" })).getAllByRole("button");
    expect(shortcuts.map((button) => button.textContent)).toEqual([...CRM_STANDARD_LOST_REASONS]);
  });
});
