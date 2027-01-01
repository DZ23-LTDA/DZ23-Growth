import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RecoveryCodesSection } from "./RecoveryCodesSection";
import { expectNoAxeViolations } from "@/test/axe";
import { fakeServer } from "@/test/fake-account-server";

const STATUS = "GET /api/auth/recovery-codes";
const GENERATE = "POST /api/auth/recovery-codes";
const codes = Array.from({ length: 10 }, (_, index) => `codigo-${index}`);

afterEach(() => vi.unstubAllGlobals());

describe("Códigos de recuperação", () => {
  it("gera, mostra uma vez, copia e baixa", async () => {
    const server = fakeServer({ [STATUS]: { data: { remaining: 0, generatedAt: null } }, [GENERATE]: { data: { recoveryCodes: codes } } });
    const user = userEvent.setup();
    const copy = vi.spyOn(navigator.clipboard, "writeText");
    const createUrl = vi.fn(() => "blob:x");
    Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const { container } = render(<RecoveryCodesSection />);
    await user.click(await screen.findByRole("button", { name: "Gerar códigos" }));
    expect(within(await screen.findByRole("list", { name: "Códigos de recuperação" })).getAllByRole("listitem")).toHaveLength(10);
    await expectNoAxeViolations(container);
    await user.click(screen.getByRole("button", { name: "Copiar códigos" }));
    expect(copy).toHaveBeenCalledWith(codes.join("\n"));
    await user.click(screen.getByRole("button", { name: "Baixar códigos" }));
    expect(click).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Já guardei os códigos" }));
    expect(screen.queryByText("codigo-0")).not.toBeInTheDocument();
    expect(screen.getByText(/Restam 10 códigos/)).toHaveTextContent("Gerar de novo invalida os antigos");
    expect(server.sent(GENERATE)).toHaveLength(1);
  });

  it("avisa quando restam poucos e confirma antes de invalidar os antigos", async () => {
    const server = fakeServer({ [STATUS]: { data: { remaining: 2, generatedAt: "2026-12-01T12:00:00.000Z" } }, [GENERATE]: { data: { recoveryCodes: codes } } });
    const user = userEvent.setup();
    render(<RecoveryCodesSection />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Restam poucos códigos");
    await user.click(screen.getByRole("button", { name: "Gerar novos códigos" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(/antigos deixam de valer/);
    expect(server.sent(GENERATE)).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "Gerar novos" }));
    await waitFor(() => expect(screen.getByText("codigo-9")).toBeInTheDocument());
  });
});
