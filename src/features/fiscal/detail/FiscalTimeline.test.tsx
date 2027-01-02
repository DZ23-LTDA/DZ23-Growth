import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";

import { makeDelivery, makeEvent } from "./detail-test-support";
import { FiscalTimeline } from "./FiscalTimeline";
import { makeHeld } from "./returns-test-support";

describe("FiscalTimeline — linha do tempo (F4-I2)", () => {
  it("lista os eventos em ordem, com quem fez, quando e o resultado", () => {
    render(
      <FiscalTimeline
        events={[
          makeEvent({ kind: "cancelamento", result: "sucesso", occurredAt: "2026-12-10T12:30:00.000Z", protocol: "135260000000555" }),
          makeEvent({ kind: "emissao", result: "sucesso", occurredAt: "2026-12-09T15:00:00.000Z", actorKind: "pessoa" }),
          makeEvent({ kind: "consulta", result: "processando", occurredAt: "2026-12-09T15:00:05.000Z", actorKind: "sistema" }),
        ]}
        deliveries={[]}
      />,
    );
    const list = screen.getByRole("list", { name: "Linha do tempo" });
    const items = within(list).getAllByRole("listitem");
    expect(items.map((item) => within(item).getByRole("heading", { level: 3 }).textContent)).toEqual([
      "Emissão", "Consulta ao emissor", "Cancelamento",
    ]);
    // Horário de Brasília (UTC−3), sem passar pelo fuso do navegador.
    expect(items[0]).toHaveTextContent("09/12/2026 12:00");
    expect(items[0]).toHaveTextContent("Uma pessoa da empresa");
    expect(items[0]).toHaveTextContent("Concluído");
    expect(items[1]).toHaveTextContent("O sistema (consulta automática)");
    expect(items[1]).toHaveTextContent("Processando…");
    expect(items[2]).toHaveTextContent("10/12/2026 09:30");
    expect(items[2]).toHaveTextContent("Protocolo 135260000000555");
  });

  it("quem fez: o nome de exibição que o servidor manda (evento e envio); sem nome, a frase genérica", () => {
    render(
      <FiscalTimeline
        events={[
          makeEvent({ kind: "emissao", occurredAt: "2026-12-09T15:00:00.000Z", actorKind: "pessoa", actorName: "Ana Souza" }),
          makeEvent({ kind: "consulta", result: "sucesso", occurredAt: "2026-12-09T15:01:00.000Z", actorKind: "pessoa", actorName: null }),
        ]}
        deliveries={[makeDelivery({ createdAt: "2026-12-09T16:00:00.000Z", actorName: "Bruno Lima" })]}
      />,
    );
    const items = within(screen.getByRole("list", { name: "Linha do tempo" })).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("09/12/2026 12:00 · Ana Souza");
    expect(items[1]).toHaveTextContent("Uma pessoa da empresa");
    expect(items[2]).toHaveTextContent("Bruno Lima");
  });

  it("carta de correção aparece com a sequência", () => {
    render(
      <FiscalTimeline
        events={[
          makeEvent({ kind: "cce", sequence: 1, occurredAt: "2026-12-09T16:00:00.000Z", result: "registrado" }),
          makeEvent({ kind: "cce", sequence: 2, occurredAt: "2026-12-09T17:00:00.000Z", result: "rejeitado", message: "Rejeição 573: duplicidade de evento." }),
        ]}
        deliveries={[]}
      />,
    );
    expect(screen.getByRole("heading", { level: 3, name: "Carta de correção nº 1" })).toBeInTheDocument();
    const second = screen.getByRole("heading", { level: 3, name: "Carta de correção nº 2" }).closest("li")!;
    expect(second).toHaveTextContent("Rejeitado");
    expect(second).toHaveTextContent("Rejeição 573: duplicidade de evento.");
  });

  it("não mostra protocolo que não existe", () => {
    render(<FiscalTimeline events={[makeEvent({ kind: "emissao", result: "processando", protocol: null })]} deliveries={[]} />);
    expect(screen.queryByText(/Protocolo/u)).toBeNull();
  });

  it("junta os envios por e-mail (destinatário mascarado) e as devoluções, na ordem do tempo", () => {
    render(
      <FiscalTimeline
        events={[
          makeEvent({ kind: "emissao", occurredAt: "2026-12-09T15:00:00.000Z" }),
          makeEvent({ kind: "devolucao", occurredAt: "2026-12-10T10:00:00.000Z" }),
        ]}
        deliveries={[
          makeDelivery({ createdAt: "2026-12-09T16:00:00.000Z" }),
          makeDelivery({ id: "env-2", recipientKind: "contador", recipient: "c***@contabil.com.br", outcome: "recusado", createdAt: "2026-12-09T17:00:00.000Z", trigger: "automatico" }),
        ]}
      />,
    );
    const items = within(screen.getByRole("list", { name: "Linha do tempo" })).getAllByRole("listitem");
    expect(items.map((item) => within(item).getByRole("heading", { level: 3 }).textContent)).toEqual([
      "Emissão", "E-mail ao cliente", "E-mail ao contador", "Devolução",
    ]);
    expect(items[1]).toHaveTextContent("m***@padaria.com.br");
    expect(items[1]).toHaveTextContent("Enviado");
    expect(items[2]).toHaveTextContent("Recusado pelo servidor de e-mail");
    expect(items[2]).toHaveTextContent("Envio automático");
  });

  it("R27: devolução guardada diz que espera a nota; a desfeita diz o motivo", () => {
    const base = { kind: "devolucao" as const, factDate: "2027-01-15", createdAt: "2027-01-15T12:00:00.000Z", createdBy: "dono-1", lines: [{ itemId: "1", quantity: "3" }], complement: null, document: null };
    render(<FiscalTimeline events={[]} deliveries={[]} returns={[{ ...base, requestId: "a", held: makeHeld() },
      { ...base, requestId: "b", held: makeHeld({ waiting: false, undone: { at: "2027-01-16T12:00:00.000Z", reason: "O cliente desistiu" } }) }]} />);
    const [waiting, undone] = within(screen.getByRole("list", { name: "Linha do tempo" })).getAllByRole("listitem");
    expect(waiting).toHaveTextContent(/Guardada, esperando a nota.*R\$\s*300,00/u);
    expect(undone).toHaveTextContent(/Desfeita.*Motivo: O cliente desistiu/u);
  });

  it("sem eventos diz que nada aconteceu ainda", () => {
    render(<FiscalTimeline events={[]} deliveries={[]} />);
    expect(screen.getByText("Nenhum evento registrado ainda.")).toBeInTheDocument();
  });

  it("sem violações de acessibilidade", async () => {
    const { container } = render(<FiscalTimeline events={[makeEvent(), makeEvent({ kind: "cce", sequence: 1 })]} deliveries={[makeDelivery()]} />);
    await expectNoAxeViolations(container);
  });
});
