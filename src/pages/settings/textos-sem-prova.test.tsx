import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { SofiaSalesAssistant } from "@/components/marketing/SofiaSalesAssistant";
import { WAITING_CREDENTIAL, bankingErrorInfo } from "@/features/banking/api";
import { NO_PROVIDER_NOTICE } from "@/features/reports/api-schedules";
import { ApiError } from "@/lib/http/ApiError";
import { listProviders } from "@/services/integrations.service";
import { PROVIDER_INTEGRATION_MODE_LABELS, providerModeLabel } from "./integration-status";

const read = (file: string) => readFileSync(resolve(process.cwd(), file), "utf8").replace(/\s+/g, " ");
const provider = (id: string) => listProviders().find((item) => item.id === id)!;

describe("PEND-230 (S1): tela não diz pronto para o que só rodou em simulador", () => {
  it("sem credencial é 'Ainda não conectado'", () => {
    expect(PROVIDER_INTEGRATION_MODE_LABELS.sem_credencial).toBe("Ainda não conectado");
    expect(WAITING_CREDENTIAL).toBe("Ainda não conectado");
    expect(NO_PROVIDER_NOTICE).toBe("E-mail ainda não conectado.");
    const bank = bankingErrorInfo(new ApiError({ code: "server", httpStatus: 503, message: "x", details: { serverCode: "BANKING_NOT_CONFIGURED" } }));
    expect(bank.message).toMatch(/^Ainda não conectado\. Falta a credencial do provedor/);
  });

  it("com credencial só vira 'Conectado' sem ressalva depois do primeiro uso certo", () => {
    expect(providerModeLabel("real", null)).toBe("Conectado, ainda não testado");
    expect(providerModeLabel("real", "2026-12-01T10:00:00.000Z")).toBe("Conectado");
    expect(providerModeLabel("sem_credencial", null)).toBe("Ainda não conectado");
    expect(providerModeLabel("desligado", null)).toBe("Desligado");
  });

  it("os arquivos das telas permitidas não trazem a frase antiga", () => {
    for (const file of ["src/features/parties/CreditCheckCard.tsx", "src/features/payment-batches/DdaInbox.tsx"]) {
      expect(read(file), file).not.toContain("Pronto, aguardando credencial");
      expect(read(file), file).toContain("NOT_CONNECTED");
    }
  });

  it("catálogo de integrações descreve só o que já funcionou", () => {
    expect(provider("stripe").shortDescription).toBe("Assinatura do DZ23. Ainda sem pagamento real testado.");
    for (const id of ["focus_nfe", "open_notas_br"]) expect(provider(id).availabilityNote).toBe("Ainda sem nota emitida de verdade.");
    expect(provider("api_keys").name).toBe("Chaves de integração");
  });

  it("site: WhatsApp oficial e Sofia aparecem como 'em breve'", () => {
    const summary = "DZ23 — CRM, atendimento, PDV, financeiro e automações em uma plataforma empresarial. WhatsApp oficial e assistente Sofia em breve.";
    const social = "Plataforma brasileira que reúne CRM, PDV, financeiro e automações. WhatsApp oficial e assistente Sofia em breve.";
    const index = read("index.html");
    expect(index).toContain(`content="${summary}"`);
    expect(index.split(`content="${social}"`)).toHaveLength(3);
    expect(read("scripts/lib/public-pages.mjs")).toContain(summary);
    expect(read("public/llms.txt")).toContain("WhatsApp oficial e assistente Sofia em breve.");
    expect(read("src/components/marketing/StructuredData.tsx")).toContain("WhatsApp oficial e assistente Sofia em breve.");
    const landing = read("src/pages/LandingPage.tsx");
    expect(landing).not.toContain("Conexão por QR");
    expect(landing).toContain("Atendimento pelo WhatsApp oficial, em breve.");
    expect(landing).toContain("Uma plataforma para CRM, vendas, PDV e financeiro. WhatsApp oficial e a assistente Sofia: em breve.");
    expect(landing).toContain('{ label: "Notas Fiscais", icon: Receipt, badge: "em breve" }');
  });

  it("respostas prontas da Sofia no site", async () => {
    const user = userEvent.setup();
    render(<SofiaSalesAssistant />);
    await user.click(screen.getByRole("button", { name: "Fale com a Sofia" }));
    await user.click(screen.getByRole("button", { name: "O que o DZ23 faz?" }));
    expect(screen.getByText(/O WhatsApp oficial vem em breve\./)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "É fácil começar?" }));
    expect(screen.getByText(/Você liga os módulos de que precisa e conecta as integrações/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Serve para meu negócio?" }));
    expect(screen.getByText(/Você liga os módulos de que precisa; o plano define os limites/)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("Todos os módulos já vêm ativos");
  });
});
