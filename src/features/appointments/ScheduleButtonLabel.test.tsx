import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { WeekGrid } from "./AgendaGrid";
import { ProfessionalColumns } from "./ProfessionalColumns";

/*
 * F5-J1 (achado do e2e de acessibilidade, regra "rótulo contém o texto visível", WCAG 2.5.3): o botão "+ Agendar" das colunas e dos dias da
 * Agenda tinha o nome acessível "Novo agendamento para/em …", que não traz a palavra "Agendar" que a pessoa vê (quem usa voz diz o que
 * lê na tela). O nome passa a começar pelo texto visível e continuar com o profissional ou o dia. Dados SINTETICOS.
 */
const norm = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/gu, " ").trim().toLowerCase();

function expectLabelHasVisibleText(button: HTMLElement) {
  const name = button.getAttribute("aria-label") ?? "";
  expect(norm(name), `nome acessível "${name}" deve conter o texto visível "${button.textContent}"`).toContain(norm(button.textContent ?? ""));
}

describe("botão '+ Agendar' (F5-J1, rótulo contém o texto visível)", () => {
  it("coluna do profissional: o nome acessível contém 'Agendar' e diz para quem", () => {
    render(
      <ProfessionalColumns date="2026-12-15" professionals={[{ id: "p1", name: "Lucas SINTETICO" }]} appointments={[]} onOpen={vi.fn()} onCreate={vi.fn()} onDropOnProfessional={null} />,
    );
    const button = screen.getByRole("button", { name: /Agendar para Lucas SINTETICO/u });
    expectLabelHasVisibleText(button);
  });

  it("dia da semana: o nome acessível contém 'Agendar' e diz em que dia", () => {
    render(<WeekGrid days={["2026-12-15"]} today="2026-12-15" appointments={[]} onOpen={vi.fn()} onCreate={vi.fn()} onDropOnDay={null} />);
    const button = screen.getByRole("button", { name: /^Agendar em /u });
    expectLabelHasVisibleText(button);
  });
});
