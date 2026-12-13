import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";
import { apiError } from "@/test/parties";

import { issueErrorInfo } from "./issue/api";
import { transportErrorInfo } from "./transport/api";
import { TransportProblemAlert } from "./transport/shared";

/** Como o servidor responde a emissão enquanto a remoção do certificado A1 foi pedida e não terminou (FIX-O8 item 7). */
const PENDING_MESSAGE = "A remoção do certificado A1 deste estabelecimento foi pedida e ainda não terminou no emissor fiscal. Nada foi enviado; conclua a remoção em Configurações fiscais (remova de novo) ou envie outro certificado.";
const pendingError = () => apiError(422, "FISCAL_PROVIDER_REJECTED", PENDING_MESSAGE, { providerCode: "CERTIFICADO_REMOCAO_PENDENTE" });
const missingError = () => apiError(422, "FISCAL_PROVIDER_REJECTED", "O open_notas_br não tem certificado A1 desta empresa. Envie o certificado em Configurações fiscais.", { providerCode: "CERTIFICADO_AUSENTE" });

describe("remoção de certificado pendente na emissão (FIX-O8 item 7, tela)", () => {
  it("issueErrorInfo reconhece o código do emissor e só ele", () => {
    expect(issueErrorInfo(pendingError())).toMatchObject({ certificateRemovalPending: true, message: PENDING_MESSAGE });
    expect(issueErrorInfo(missingError()).certificateRemovalPending).toBe(false);
    expect(issueErrorInfo(apiError(422, "FISCAL_PROVIDER_REJECTED", "recusou")).certificateRemovalPending).toBe(false);
    expect(issueErrorInfo(new Error("rede")).certificateRemovalPending).toBe(false);
  });

  it("transportErrorInfo (transporte, utilidades e DC-e) leva o mesmo sinal", () => {
    expect(transportErrorInfo(pendingError()).certificateRemovalPending).toBe(true);
    expect(transportErrorInfo(missingError()).certificateRemovalPending).toBe(false);
  });

  it("o aviso das emissões de transporte e utilidades mostra a mensagem do servidor e leva a concluir a remoção em Configurações fiscais", async () => {
    const view = render(<MemoryRouter><TransportProblemAlert info={transportErrorInfo(pendingError())} /></MemoryRouter>);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(PENDING_MESSAGE);
    expect(alert).toHaveTextContent("A remoção do certificado está em andamento: nenhuma nota sai até ela terminar.");
    expect(within(alert).getByRole("link", { name: "Concluir a remoção do certificado" })).toHaveAttribute("href", "/dashboard/configuracoes/fiscal#certificado");
    await expectNoAxeViolations(view.container);
  });

  it("outro erro do emissor não ganha o atalho do certificado", () => {
    render(<MemoryRouter><TransportProblemAlert info={transportErrorInfo(missingError())} /></MemoryRouter>);
    expect(screen.queryByRole("link", { name: "Concluir a remoção do certificado" })).toBeNull();
  });
});
