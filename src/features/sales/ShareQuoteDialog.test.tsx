import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, routeApi } from "@/test/parties";
import { preencher } from "@/test/preencher";

import { callsTo, newServer, salesRoutes, type FakeSalesServer } from "./g5-fake-server";
import { makeDoc, renderSalesPage } from "./g5-test-utils";
import { ShareQuoteDialog } from "./ShareQuoteDialog";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const mockedApi = apiMock(api);
let server: FakeSalesServer;
const LINK = "https://app.exemplo.test/orcamento/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

function open(onOpenChange = vi.fn()) {
  return renderSalesPage(<ShareQuoteDialog document={makeDoc()} partyName="Maria Silva Comércio" open onOpenChange={onOpenChange} />);
}

beforeEach(() => {
  vi.clearAllMocks();
  server = newServer({ docs: [makeDoc()] });
  routeApi(mockedApi, salesRoutes(server));
});

describe("ShareQuoteDialog (F2-G5 + C9)", () => {
  it("gera o link, mostra a validade, copia e monta o WhatsApp com o texto e o link", async () => {
    const user = userEvent.setup();
    // Depois do `setup`: o user-event troca a área de transferência pela dele.
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    open();
    const dialog = screen.getByRole("dialog", { name: "Enviar orçamento nº 12" });
    await user.click(within(dialog).getByRole("button", { name: "Gerar link de aprovação" }));
    const field = await within(dialog).findByLabelText("Link do orçamento");
    expect(field).toHaveValue(LINK);
    expect(within(dialog).getByText(/Vale até 17\/12\/2026/u)).toBeInTheDocument();
    expect(callsTo(server, "POST", /\/share$/u)).toHaveLength(1);

    await user.click(within(dialog).getByRole("button", { name: "Copiar link" }));
    expect(writeText).toHaveBeenCalledWith(LINK);
    expect(await within(dialog).findByText("Link copiado.")).toBeInTheDocument();

    const whatsapp = within(dialog).getByRole("link", { name: /Enviar pelo WhatsApp/u });
    const href = new URL(whatsapp.getAttribute("href")!);
    expect(href.origin).toBe("https://wa.me");
    expect(href.searchParams.get("text")).toContain("Orçamento nº 12");
    expect(href.searchParams.get("text")).toContain(LINK);
    expect(whatsapp).toHaveAttribute("rel", expect.stringContaining("noopener"));
  });

  it("e-mail: envia { to, url, idempotencyKey } e confirma", async () => {
    const user = userEvent.setup();
    open();
    const dialog = screen.getByRole("dialog", { name: "Enviar orçamento nº 12" });
    await user.click(within(dialog).getByRole("button", { name: "Gerar link de aprovação" }));
    await within(dialog).findByLabelText("Link do orçamento");
    await preencher(user, within(dialog).getByLabelText("E-mail do cliente"), "compras@cliente.test");
    await user.click(within(dialog).getByRole("button", { name: "Enviar por e-mail" }));
    await waitFor(() => expect(callsTo(server, "POST", /\/send-email$/u)).toHaveLength(1));
    expect(callsTo(server, "POST", /\/send-email$/u)[0]?.body).toMatchObject({ to: "compras@cliente.test", url: LINK, idempotencyKey: expect.any(String) });
    expect(await within(dialog).findByText("E-mail enviado para compras@cliente.test.")).toBeInTheDocument();
  });

  it("F2-FIX14: nova tentativa depois de falha reusa a MESMA chave (o provedor não manda duas vezes); envio novo depois do sucesso usa chave nova", async () => {
    let failures = 1;
    server.overrides.set("POST /api/sales/documents/doc-orc-1/send-email", () => {
      if (failures > 0) {
        failures -= 1;
        throw apiError(502, "QUOTE_EMAIL_FAILED", "O provedor de e-mail não aceitou o envio. Nada foi registrado; tente de novo em instantes.");
      }
      return { provider: "simulador", recipient: "c***@cliente.test" };
    });
    const user = userEvent.setup();
    open();
    const dialog = screen.getByRole("dialog", { name: "Enviar orçamento nº 12" });
    await user.click(within(dialog).getByRole("button", { name: "Gerar link de aprovação" }));
    await within(dialog).findByLabelText("Link do orçamento");
    await preencher(user, within(dialog).getByLabelText("E-mail do cliente"), "compras@cliente.test");
    const send = within(dialog).getByRole("button", { name: "Enviar por e-mail" });
    await user.click(send);
    expect(await within(dialog).findByText(/não aceitou o envio/u)).toBeInTheDocument();
    await user.click(send);
    expect(await within(dialog).findByText("E-mail enviado para compras@cliente.test.")).toBeInTheDocument();
    await user.click(send);
    await waitFor(() => expect(callsTo(server, "POST", /\/send-email$/u)).toHaveLength(3));
    const keys = callsTo(server, "POST", /\/send-email$/u).map((call) => (call.body as { idempotencyKey: string }).idempotencyKey);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("503 sem e-mail configurado: mostra a mensagem e sugere o WhatsApp (o link continua na tela)", async () => {
    server.overrides.set("POST /api/sales/documents/doc-orc-1/send-email", () => {
      throw apiError(503, "QUOTE_EMAIL_NOT_CONFIGURED", "O envio de e-mail ainda não está configurado. Copie o link e mande pelo WhatsApp, ou configure o e-mail em Integrações.");
    });
    const user = userEvent.setup();
    open();
    const dialog = screen.getByRole("dialog", { name: "Enviar orçamento nº 12" });
    await user.click(within(dialog).getByRole("button", { name: "Gerar link de aprovação" }));
    await within(dialog).findByLabelText("Link do orçamento");
    await preencher(user, within(dialog).getByLabelText("E-mail do cliente"), "compras@cliente.test");
    await user.click(within(dialog).getByRole("button", { name: "Enviar por e-mail" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("O envio de e-mail ainda não está configurado.");
    expect(within(dialog).getByLabelText("Link do orçamento")).toHaveValue(LINK);
  });

  it("429: limite de envios vira mensagem clara", async () => {
    server.overrides.set("POST /api/sales/documents/doc-orc-1/send-email", () => {
      throw apiError(429, "QUOTE_EMAIL_RATE_LIMITED", "Esta empresa já enviou 20 orçamentos por e-mail na última hora. Espere um pouco ou mande o link pelo WhatsApp.");
    });
    const user = userEvent.setup();
    open();
    const dialog = screen.getByRole("dialog", { name: "Enviar orçamento nº 12" });
    await user.click(within(dialog).getByRole("button", { name: "Gerar link de aprovação" }));
    await within(dialog).findByLabelText("Link do orçamento");
    await preencher(user, within(dialog).getByLabelText("E-mail do cliente"), "compras@cliente.test");
    await user.click(within(dialog).getByRole("button", { name: "Enviar por e-mail" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("já enviou 20 orçamentos");
  });

  it("e-mail inválido é barrado na tela, sem chamar a API", async () => {
    const user = userEvent.setup();
    open();
    const dialog = screen.getByRole("dialog", { name: "Enviar orçamento nº 12" });
    await user.click(within(dialog).getByRole("button", { name: "Gerar link de aprovação" }));
    await within(dialog).findByLabelText("Link do orçamento");
    await preencher(user, within(dialog).getByLabelText("E-mail do cliente"), "sem-arroba");
    await user.click(within(dialog).getByRole("button", { name: "Enviar por e-mail" }));
    expect(await within(dialog).findByText("Informe um e-mail válido, como nome@empresa.com.br.")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("E-mail do cliente")).toHaveAttribute("aria-invalid", "true");
    expect(callsTo(server, "POST", /\/send-email$/u)).toHaveLength(0);
  });

  it("revogar o link chama DELETE e tira o link da tela", async () => {
    const user = userEvent.setup();
    open();
    const dialog = screen.getByRole("dialog", { name: "Enviar orçamento nº 12" });
    await user.click(within(dialog).getByRole("button", { name: "Gerar link de aprovação" }));
    await within(dialog).findByLabelText("Link do orçamento");
    await user.click(within(dialog).getByRole("button", { name: "Revogar link" }));
    await waitFor(() => expect(callsTo(server, "DELETE", /\/share$/u)).toHaveLength(1));
    expect(within(dialog).queryByLabelText("Link do orçamento")).not.toBeInTheDocument();
    expect(within(dialog).getByText("Link revogado: quem tinha o endereço não abre mais o orçamento.")).toBeInTheDocument();
  });

  it("validade vencida (422) explica que é preciso mudar a validade", async () => {
    server.overrides.set("POST /api/sales/documents/doc-orc-1/share", () => {
      throw apiError(422, "QUOTE_SHARE_EXPIRED", "A validade do orçamento já passou. Altere a validade e gere o link de novo.");
    });
    const user = userEvent.setup();
    open();
    const dialog = screen.getByRole("dialog", { name: "Enviar orçamento nº 12" });
    await user.click(within(dialog).getByRole("button", { name: "Gerar link de aprovação" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("A validade do orçamento já passou.");
  });

  it("sem violações de acessibilidade (axe)", async () => {
    const user = userEvent.setup();
    open();
    const dialog = screen.getByRole("dialog", { name: "Enviar orçamento nº 12" });
    await expectNoAxeViolations(dialog);
    await user.click(within(dialog).getByRole("button", { name: "Gerar link de aprovação" }));
    await within(dialog).findByLabelText("Link do orçamento");
    await expectNoAxeViolations(dialog);
  });
});
