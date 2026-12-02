import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";
import { preencher } from "@/test/preencher";

import { LoseDialog } from "./LoseDialog";

describe("LoseDialog (F2-G10)", () => {
  it("perder sem motivo bloqueia e foca o campo com a mensagem", async () => {
    const onConfirm = vi.fn();
    const user = userEvent.setup();
    render(<LoseDialog open title="Cestas de Natal" onConfirm={onConfirm} onCancel={vi.fn()} />);
    const dialogo = await screen.findByRole("dialog", { name: "Marcar “Cestas de Natal” como perdida" });
    await user.click(screen.getByRole("button", { name: "Marcar como perdida" }));
    expect(onConfirm).not.toHaveBeenCalled();
    const motivo = screen.getByLabelText("Motivo da perda");
    expect(motivo).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("Informe o motivo da perda (ex.: preço, prazo, concorrente).")).toBeInTheDocument();
    expect(motivo).toHaveFocus();
    await expectNoAxeViolations(dialogo);
  });

  it("escolher um motivo comum preenche e confirma com o texto limpo", async () => {
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<LoseDialog open title="Cestas de Natal" onConfirm={onConfirm} onCancel={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "Preço" }));
    await user.click(screen.getByRole("button", { name: "Marcar como perdida" }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith("Preço"));
  });

  it("motivo digitado vai sem espaços nas pontas; erro do servidor aparece no diálogo", async () => {
    const onConfirm = vi.fn().mockRejectedValue(new ApiError({ code: "validation", httpStatus: 422, message: "Informe o motivo da perda (ex.: preço, prazo, concorrente).", details: { serverCode: "OPPORTUNITY_LOST_REASON_REQUIRED" } }));
    const user = userEvent.setup();
    render(<LoseDialog open title="Cestas de Natal" onConfirm={onConfirm} onCancel={vi.fn()} />);
    await preencher(user, await screen.findByLabelText("Motivo da perda"), "  Fechou com o concorrente  ");
    await user.click(screen.getByRole("button", { name: "Marcar como perdida" }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith("Fechou com o concorrente"));
    expect(await screen.findByText("Informe o motivo da perda (ex.: preço, prazo, concorrente).")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });
});
