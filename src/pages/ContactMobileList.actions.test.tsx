import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { Client } from "@/types/sofia";

import { ContactMobileList } from "./ContactsPage";

/**
 * F1-FIX12 item B (auditoria DeepSeek do FIX9): a linha de ações da lista móvel tinha 3 colunas
 * fixas; sem editar/excluir sobrava "Ver" com duas colunas vazias. A grade acompanha o número de
 * ações que o perfil tem.
 */
const client = { id: "c1", name: "Maria", company: "Padaria", status: "Cliente", phone: "", email: "", tags: [] } as unknown as Client;

function actionsRow() {
  return screen.getByRole("button", { name: /Ver/u }).parentElement!;
}

describe("Lista móvel de clientes: ações ocupam a linha (F1-FIX12 item B)", () => {
  it("só Ver: uma coluna", () => {
    render(<ContactMobileList clients={[client]} onView={vi.fn()} />);
    expect(actionsRow().className).toContain("grid-cols-1");
    expect(actionsRow().children).toHaveLength(1);
  });

  it("Ver e Editar: duas colunas", () => {
    render(<ContactMobileList clients={[client]} onView={vi.fn()} onEdit={vi.fn()} />);
    expect(actionsRow().className).toContain("grid-cols-2");
    expect(actionsRow().children).toHaveLength(2);
  });

  it("Ver, Editar e Excluir: três colunas", () => {
    render(<ContactMobileList clients={[client]} onView={vi.fn()} onEdit={vi.fn()} onDelete={vi.fn()} />);
    expect(actionsRow().className).toContain("grid-cols-3");
    expect(actionsRow().children).toHaveLength(3);
  });
});
