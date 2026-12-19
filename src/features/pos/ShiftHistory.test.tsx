import { screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";

import type { ShiftEvent, ShiftEventType } from "./api";
import { ShiftHistory } from "./ShiftHistory";
import { SHIFT, fakeApi, installPosFake, makeHistory, makeShift, newPosFake, renderPos, type FakePos } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));

const mockedApi = fakeApi(api);
let server: FakePos;

/** Evento do turno tipado como o servidor devolve (G-16: sem conversão forçada de tipo). */
const event = (id: string, eventType: ShiftEventType, extra: Partial<ShiftEvent> = {}): ShiftEvent => ({
  id, eventType, closingSeq: null, amountCents: null, reason: null, approvedBy: null, payload: {},
  createdAt: "2026-12-19T12:00:00.000Z", createdBy: "usuario-1", ...extra,
});

describe("ShiftHistory — fechamentos numerados e eventos (F5-D7, ADR-0008 §2.4)", () => {
  beforeEach(() => {
    server = newPosFake();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    installPosFake(mockedApi, server);
  });

  it("histórico mostra os dois fechamentos depois de reabrir", async () => {
    const shift = makeShift({ status: "fechado", closingSeq: 2, closedAt: "2026-12-19T21:00:00.000Z" });
    server.current = null;
    server.details[SHIFT] = { shift, closing: null, divergenceAccepted: false, reopenPreviewHash: null, acceptDivergencePreviewHash: null };
    server.histories[SHIFT] = makeHistory(shift, {
      events: [
        event("e1", "aberto", { amountCents: 10000 }),
        event("e2", "fechamento", { closingSeq: 1, createdAt: "2026-12-19T20:00:00.000Z" }),
        event("e3", "reabertura", { closingSeq: 1, reason: "Contagem errada do dinheiro", approvedBy: "gerente-1", createdAt: "2026-12-19T20:10:00.000Z" }),
        event("e4", "fechamento", { closingSeq: 2, createdAt: "2026-12-19T21:00:00.000Z" }),
      ],
      closings: [
        { closingSeq: 1, lines: [{ method: "dinheiro", expectedCents: 7550, informedCents: 7000, differenceCents: -550, justification: "Contei uma nota a menos" }] },
        { closingSeq: 2, lines: [{ method: "dinheiro", expectedCents: 7550, informedCents: 7550, differenceCents: 0, justification: null }] },
      ],
    });
    const { container } = renderPos(<ShiftHistory shiftId={SHIFT} />);
    const first = await screen.findByRole("region", { name: "Fechamento 1 (deixou de valer)" });
    const second = screen.getByRole("region", { name: "Fechamento 2 (vigente)" });
    expect(within(first).getByText(/R\$\s*70,00/u)).toBeInTheDocument();
    expect(within(first).getByText("Contei uma nota a menos")).toBeInTheDocument();
    expect(within(second).getByText(/R\$\s*75,50/u)).toBeInTheDocument();
    const events = screen.getByRole("list", { name: "Eventos do turno" });
    expect(within(events).getByText(/Reaberto/u)).toBeInTheDocument();
    expect(within(events).getByText(/Contagem errada do dinheiro/u)).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("turno sem fechamento: diz que ainda não foi fechado", async () => {
    const { container } = renderPos(<ShiftHistory shiftId={SHIFT} />);
    expect(await screen.findByText("Este turno ainda não foi fechado.")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });
});
