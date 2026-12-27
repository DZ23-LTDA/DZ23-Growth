import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { preencher } from "@/test/preencher";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";

import { SelfServiceIntegrationPanel } from "@/components/integrations/SelfServiceIntegrationPanel";
import { getProvider } from "@/services/integrations.service";
import { ApiError } from "@/lib/api";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const state = vi.hoisted(() => ({
  connect: vi.fn(),
  test: vi.fn(),
  sendEmail: vi.fn(),
  isError: false,
  refetch: vi.fn(),
  connection: undefined as {
    lastTestedAt: string;
    baseUrl?: string;
    webhookPath?: string;
    status?: "connected" | "pending_verification" | "error";
    // Campos que a API nunca deveria devolver; o teste os planta para provar que a tela não os exibe.
    [segredoPlantado: string]: unknown;
  } | undefined,
}));

vi.mock("@/services/integration-connections.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/integration-connections.service")>();
  return {
    ...actual,
    useIntegrationConnectionState: () => ({ connection: state.connection, isError: state.isError, refetch: state.refetch }),
    useIntegrationConnectionMutations: () => ({
      connect: { mutate: state.connect, isPending: false },
      test: { mutate: state.test, isPending: false },
      disconnect: { mutate: vi.fn(), isPending: false },
      sendEmail: { mutate: state.sendEmail, isPending: false },
    }),
  };
});

beforeEach(() => {
  state.connect.mockReset();
  state.test.mockReset();
  state.sendEmail.mockReset();
  state.refetch.mockReset();
  state.isError = false;
  state.connection = undefined;
});

describe("SelfServiceIntegrationPanel e-mail", () => {
  it("não permite sobrescrever credenciais quando o status não pode ser consultado", async () => {
    const provider = getProvider("resend");
    if (!provider || provider.id !== "resend") throw new Error("Resend provider is not catalogued.");
    state.isError = true;
    const user = userEvent.setup();

    render(<SelfServiceIntegrationPanel provider={{ ...provider, id: "resend" }} />);

    expect(screen.getByText("Status da integração indisponível")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Validar e conectar" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Consultar novamente" }));
    expect(state.refetch).toHaveBeenCalledTimes(1);
  });

  it("não apresenta uma conexão em erro como conectada", () => {
    const provider = getProvider("resend");
    if (!provider || provider.id !== "resend") throw new Error("Resend provider is not catalogued.");
    state.connection = { lastTestedAt: "2026-07-29T12:00:00.000Z", status: "error" };
    render(<SelfServiceIntegrationPanel provider={{ ...provider, id: "resend" }} />);

    expect(screen.getByText("A integração precisa de atenção")).toBeInTheDocument();
    expect(screen.queryByText("Integração conectada")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Testar agora" })).toBeInTheDocument();
  });
  it("preserva a causa segura e acionável ao testar novamente uma conexão", async () => {
    const provider = getProvider("resend");
    if (!provider || provider.id !== "resend") throw new Error("Resend provider is not catalogued.");
    state.connection = { lastTestedAt: "2026-07-25T12:00:00.000Z" };
    const user = userEvent.setup();
    render(<SelfServiceIntegrationPanel provider={{ ...provider, id: "resend" }} />);

    await user.click(screen.getByRole("button", { name: "Testar agora" }));
    const options = state.test.mock.calls[0]?.[1] as { onError?: (error: unknown) => void } | undefined;
    options?.onError?.(new ApiError({
      code: "server", httpStatus: 502, message: "raw failure", requestId: "safe-request",
      details: { serverCode: "INTEGRATION_PROVIDER_TLS_FAILED" },
    }));

    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("certificado de segurança"));
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining("raw failure"));
  });

  it("orienta e envia as credenciais compostas do Resend", async () => {
    const provider = getProvider("resend");
    if (!provider || provider.id !== "resend") {
      throw new Error("Resend provider is not catalogued.");
    }
    const user = userEvent.setup();
    render(<SelfServiceIntegrationPanel provider={{ ...provider, id: "resend" }} />);

    expect(screen.getByText("Como conectar Resend")).toBeInTheDocument();
    expect(screen.getByText(/domínio que será usado/i)).toBeInTheDocument();
    const submit = screen.getByRole("button", { name: "Validar e conectar" });

    await user.click(screen.getByLabelText("E-mail remetente"));
    await user.paste("contato@example.com");
    await user.click(screen.getByLabelText("Nome do remetente (opcional)"));
    await user.paste("Equipe DZ23");
    await user.click(screen.getByLabelText("API Key"));
    await user.paste("re_1234567890_secure");
    await user.click(submit);

    expect(state.connect).toHaveBeenLastCalledWith(
      {
        credentials: {
          apiKey: "re_1234567890_secure",
          fromEmail: "contato@example.com",
          fromName: "Equipe DZ23",
        },
      },
      expect.objectContaining({
        onSuccess: expect.any(Function),
        onError: expect.any(Function),
      }),
    );
  });

  it("orienta e envia as credenciais compostas de SMTP", async () => {
    const provider = getProvider("smtp");
    if (!provider || provider.id !== "smtp") {
      throw new Error("SMTP provider is not catalogued.");
    }
    const user = userEvent.setup();
    render(<SelfServiceIntegrationPanel provider={{ ...provider, id: "smtp" }} />);

    expect(screen.getByText("Como conectar Servidor SMTP")).toBeInTheDocument();
    const submit = screen.getByRole("button", { name: "Validar e conectar" });
    expect(submit).toBeDisabled();

    await user.click(screen.getByLabelText("Servidor SMTP"));
    await user.paste("smtp.example.com");
    await user.clear(screen.getByLabelText("Porta"));
    await user.paste("587");
    await user.click(screen.getByLabelText("Usuário SMTP"));
    await user.paste("mailer@example.com");
    await user.click(screen.getByLabelText("E-mail remetente"));
    await user.paste("contato@example.com");
    await user.click(screen.getByLabelText("Senha SMTP ou senha de aplicativo"));
    await user.paste("password-secure");
    await user.click(submit);

    expect(state.connect).toHaveBeenLastCalledWith(
      {
        credentials: {
          host: "smtp.example.com",
          port: 587,
          secure: false,
          username: "mailer@example.com",
          password: "password-secure",
          fromEmail: "contato@example.com",
        },
      },
      expect.objectContaining({
        onSuccess: expect.any(Function),
        onError: expect.any(Function),
      }),
    );
  });

  it("libera o envio real somente depois de existir uma conexão", async () => {
    const provider = getProvider("resend");
    if (!provider || provider.id !== "resend") {
      throw new Error("Resend provider is not catalogued.");
    }
    state.connection = { lastTestedAt: "2026-07-25T12:00:00.000Z" };
    const user = userEvent.setup();
    render(<SelfServiceIntegrationPanel provider={{ ...provider, id: "resend" }} />);

    expect(screen.getByText("Integração conectada")).toBeInTheDocument();
    const send = screen.getByRole("button", { name: "Enviar e-mail" });
    expect(send).toBeDisabled();

    await preencher(user, screen.getByLabelText("Destinatário"), "cliente@example.com");
    await preencher(user, screen.getByLabelText("Assunto"), "Boas-vindas");
    await preencher(user, screen.getByLabelText("Mensagem"), "Sua conta está pronta.");
    expect(send).toBeEnabled();
    await user.click(send);

    expect(state.sendEmail).toHaveBeenCalledWith(
      {
        to: "cliente@example.com",
        subject: "Boas-vindas",
        text: "Sua conta está pronta.",
      },
      expect.objectContaining({
        onSuccess: expect.any(Function),
        onError: expect.any(Function),
      }),
    );
  });
});

describe("SelfServiceIntegrationPanel Evolution", () => {
  it("exige URL HTTPS do servidor e envia a chave somente ao backend", async () => {
    const provider = getProvider("evolution");
    if (!provider || provider.id !== "evolution") {
      throw new Error("Evolution provider is not catalogued.");
    }
    const user = userEvent.setup();
    render(<SelfServiceIntegrationPanel provider={{ ...provider, id: "evolution" }} />);

    expect(screen.getByText("Como conectar WhatsApp / Evolution")).toBeInTheDocument();
    const submit = screen.getByRole("button", { name: "Validar e conectar" });
    await preencher(user, screen.getByLabelText("API Key global da Evolution"), "evolution-global-key-secure");
    expect(submit).toBeDisabled();
    await preencher(user, screen.getByLabelText("URL pública da Evolution API"), "https://evolution.example.com/");
    expect(submit).toBeEnabled();
    await user.click(submit);

    expect(state.connect).toHaveBeenCalledWith(
      { apiKey: "evolution-global-key-secure", baseUrl: "https://evolution.example.com" },
      expect.objectContaining({ onSuccess: expect.any(Function), onError: expect.any(Function) }),
    );
  });
});

describe("SelfServiceIntegrationPanel Evolution: URL insegura", () => {
  // Mesma regra do backend (assertSafeIntegrationBaseUrl): HTTPS, sem usuário/senha/query/fragmento,
  // sem localhost nem IP de rede privada.
  it.each([
    ["http://evolution.example.com", "O endereço precisa começar com https://."],
    ["https://localhost:8080", "Use um endereço público: localhost e redes internas são recusados."],
    ["https://192.168.0.10", "Use um endereço público: localhost e redes internas são recusados."],
    ["https://10.0.0.5", "Use um endereço público: localhost e redes internas são recusados."],
    ["https://[::1]", "Use um endereço público: localhost e redes internas são recusados."],
    ["https://admin:senha@evolution.example.com", "Não inclua usuário, senha, parâmetros (?) ou âncora (#) no endereço."],
    ["https://evolution.example.com/?token=abc", "Não inclua usuário, senha, parâmetros (?) ou âncora (#) no endereço."],
    ["evolution.example.com", "Informe um endereço completo, como https://evolution.suaempresa.com.br."],
  ])("recusa %s com mensagem em português e não envia", async (url, message) => {
    const provider = getProvider("evolution");
    if (!provider || provider.id !== "evolution") throw new Error("Evolution provider is not catalogued.");
    const user = userEvent.setup();
    render(<SelfServiceIntegrationPanel provider={{ ...provider, id: "evolution" }} />);

    await preencher(user, screen.getByLabelText("API Key global da Evolution"), "evolution-global-key-secure");
    await preencher(user, screen.getByLabelText("URL pública da Evolution API"), url);

    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Validar e conectar" })).toBeDisabled();
    expect(state.connect).not.toHaveBeenCalled();
  });
});

describe("SelfServiceIntegrationPanel Focus NFe: RNTRC do transportador", () => {
  function renderFocus() {
    const provider = getProvider("focus_nfe");
    if (!provider || provider.id !== "focus_nfe") throw new Error("Focus NFe provider is not catalogued.");
    render(<SelfServiceIntegrationPanel provider={{ ...provider, id: "focus_nfe" }} />);
    return {
      tokenField: screen.getByLabelText(provider.advancedApiKey?.label ?? "API Key ou token"),
      rntrcField: screen.getByLabelText("RNTRC do transportador (opcional)"),
      submit: screen.getByRole("button", { name: "Validar e conectar" }),
    };
  }

  it("sem RNTRC envia só a chave, como antes", async () => {
    const user = userEvent.setup();
    const { tokenField, submit } = renderFocus();

    expect(screen.getByText(/Só para emitir CT-e e MDF-e pela Focus NFe/)).toBeInTheDocument();
    await preencher(user, tokenField, "focus-token-sintetico-123");
    await user.click(submit);

    expect(state.connect).toHaveBeenCalledWith(
      { apiKey: "focus-token-sintetico-123" },
      expect.objectContaining({ onSuccess: expect.any(Function), onError: expect.any(Function) }),
    );
  });

  it("com RNTRC envia a chave e o RNTRC juntos", async () => {
    const user = userEvent.setup();
    const { tokenField, rntrcField, submit } = renderFocus();

    await preencher(user, tokenField, "focus-token-sintetico-123");
    await preencher(user, rntrcField, "12345678");
    await user.click(submit);

    expect(state.connect).toHaveBeenCalledWith(
      { credentials: { apiKey: "focus-token-sintetico-123", rntrc: "12345678" } },
      expect.objectContaining({ onSuccess: expect.any(Function), onError: expect.any(Function) }),
    );
  });

  it("RNTRC com 7 dígitos deixa o botão desabilitado", async () => {
    const user = userEvent.setup();
    const { tokenField, rntrcField, submit } = renderFocus();

    await preencher(user, tokenField, "focus-token-sintetico-123");
    expect(submit).toBeEnabled();
    await preencher(user, rntrcField, "1234567");

    expect(submit).toBeDisabled();
    expect(state.connect).not.toHaveBeenCalled();
  });
});

describe("SelfServiceIntegrationPanel Ollama Cloud", () => {
  it("conecta modelo e chave do Ollama Cloud sem pedir URL de servidor próprio", async () => {
    const provider = getProvider("ollama_cloud");
    if (!provider || provider.id !== "ollama_cloud") {
      throw new Error("Ollama Cloud provider is not catalogued.");
    }
    const user = userEvent.setup();
    render(<SelfServiceIntegrationPanel provider={{ ...provider, id: "ollama_cloud" }} />);

    expect(screen.getByText("Como conectar Ollama Cloud")).toBeInTheDocument();
    expect(screen.getByText(/primeiro o DeepSeek/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/URL/i)).not.toBeInTheDocument();

    const submit = screen.getByRole("button", { name: "Validar e conectar" });
    expect(submit).toBeDisabled();
    await preencher(user, screen.getByLabelText("Modelo"), "gpt-oss:120b");
    await preencher(user, screen.getByLabelText("Chave de API do Ollama Cloud"), "tenant-ollama-token-secure");
    expect(submit).toBeEnabled();
    await user.click(submit);

    expect(state.connect).toHaveBeenCalledWith(
      {
        credentials: {
          model: "gpt-oss:120b",
          bearerToken: "tenant-ollama-token-secure",
        },
      },
      expect.objectContaining({
        onSuccess: expect.any(Function),
        onError: expect.any(Function),
      }),
    );
  });

  it("mostra status e endereço sem expor o modelo ou credenciais", () => {
    const provider = getProvider("ollama_cloud");
    if (!provider || provider.id !== "ollama_cloud") {
      throw new Error("Ollama Cloud provider is not catalogued.");
    }
    const segredo = "segredo-plantado-ollama-9f2c7e1a";
    state.connection = {
      lastTestedAt: "2026-07-25T12:00:00.000Z",
      baseUrl: "https://ollama.com",
      model: "gpt-oss:120b",
      bearerToken: segredo,
      credentials: { bearerToken: segredo, model: "gpt-oss:120b" },
    };

    const { container } = render(<SelfServiceIntegrationPanel provider={{ ...provider, id: "ollama_cloud" }} />);

    expect(container.innerHTML).not.toContain(segredo);
    expect(screen.queryByDisplayValue(segredo)).not.toBeInTheDocument();
    expect(container.textContent).not.toContain("gpt-oss:120b");

    expect(screen.getByText("Integração conectada")).toBeInTheDocument();
    expect(screen.getByText("Servidor: https://ollama.com")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Testar agora" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Desconectar" })).toBeInTheDocument();
    expect(screen.queryByDisplayValue("gpt-oss:120b")).not.toBeInTheDocument();
  });

  it("não conecta com chave curta ou modelo inválido", async () => {
    const provider = getProvider("ollama_cloud");
    if (!provider || provider.id !== "ollama_cloud") {
      throw new Error("Ollama Cloud provider is not catalogued.");
    }
    render(<SelfServiceIntegrationPanel provider={{ ...provider, id: "ollama_cloud" }} />);
    const submit = screen.getByRole("button", { name: "Validar e conectar" });

    fireEvent.change(screen.getByLabelText("Modelo"), { target: { value: "modelo com espaço" } });
    fireEvent.change(screen.getByLabelText("Chave de API do Ollama Cloud"), { target: { value: "curta" } });

    expect(submit).toBeDisabled();
    expect(state.connect).not.toHaveBeenCalled();
  });
});

describe("SelfServiceIntegrationPanel emissor fiscal (F4-J2)", () => {
  it("F7-ON-AUTO: emissor ligado pelo DZ23 é dito como tal, sem campo de chave nem botão de trocar, testar ou remover", () => {
    const provider = getProvider("open_notas_br");
    if (!provider) throw new Error("emissor fora do catálogo");
    state.connection = { id: "c-1", providerId: "open_notas_br", status: "connected", managed: true, lastTestedAt: "2026-12-26T12:00:00.000Z" };
    render(<SelfServiceIntegrationPanel provider={{ ...provider, id: "open_notas_br" }} />);
    expect(screen.getByText("Emissor ligado pelo DZ23")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByLabelText("Chave de API")).toBeNull();
  });

  it("conecta o open_notas_br só com a chave da empresa, com os passos do emissor e sem campo de endereço", async () => {
    const provider = getProvider("open_notas_br");
    if (!provider || provider.id !== "open_notas_br") throw new Error("open_notas_br não está no catálogo.");
    const user = userEvent.setup();
    render(<SelfServiceIntegrationPanel provider={{ ...provider, id: "open_notas_br" }} />);

    expect(screen.getByText(/a chave é conferida contra o CNPJ dela/u)).toBeInTheDocument();
    expect(screen.queryByText(/Abra o painel oficial/u)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/URL|Servidor/u)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Chave de API"), "onb-SINTETICO-chave-de-teste-0001");
    await user.click(screen.getByRole("button", { name: "Validar e conectar" }));
    expect(state.connect).toHaveBeenCalledWith({ apiKey: "onb-SINTETICO-chave-de-teste-0001" }, expect.anything());
  });
});
