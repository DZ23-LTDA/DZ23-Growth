import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { CertificateSection } from "./CertificateSection";
import { CERT_PASSWORD, ESTAB_MATRIZ, bindSettingsApi, makeCertificate, makeStatus, newSettingsFake, type FakeSettings } from "./settings-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as Parameters<typeof bindSettingsApi>[0] & { post: { mock: { calls: unknown[][] } }; get: { mockReset: () => void } };
let fake: FakeSettings;

const pfx = (name = "empresa.pfx") => new File([new Uint8Array(400).fill(7)], name, { type: "application/x-pkcs12" });
const uploads = () => fake.writes.filter((write) => write.path === "/api/fiscal/v2/certificates");

function renderSection() {
  return renderFiscal(<CertificateSection establishment={{ id: ESTAB_MATRIZ, name: "Matriz" }} />, "/dashboard/configuracoes/fiscal");
}

async function sendCertificate(user: ReturnType<typeof userEvent.setup>, password = CERT_PASSWORD, name = "empresa.pfx") {
  await user.upload(await screen.findByLabelText("Arquivo do certificado (.pfx ou .p12)"), pfx(name));
  await user.type(screen.getByLabelText("Senha do certificado"), password);
  await user.click(screen.getByRole("button", { name: /^(Enviar|Substituir) certificado$/u }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  fake = newSettingsFake();
  bindSettingsApi(mockedApi, fake);
});

describe("CertificateSection — certificado digital A1 (F4-I5, R1)", () => {
  it("sem certificado: diz que falta e oferece o envio com arquivo e senha rotulados", async () => {
    renderSection();
    const section = await screen.findByRole("region", { name: "Certificado digital A1" });
    expect(await within(section).findByText("Nenhum certificado enviado para Matriz.")).toBeInTheDocument();
    expect(within(section).getByLabelText("Arquivo do certificado (.pfx ou .p12)")).toBeInTheDocument();
    expect(within(section).getByLabelText("Senha do certificado")).toHaveAttribute("type", "password");
    expect(within(section).getByRole("button", { name: "Enviar certificado" })).toBeInTheDocument();
  });

  it("com certificado: mostra titular, CNPJ, validade e a situação, como o servidor devolveu", async () => {
    fake.statuses.set(ESTAB_MATRIZ, makeStatus({ certificate: makeCertificate(), daysToExpire: 31 }));
    renderSection();
    const section = await screen.findByRole("region", { name: "Certificado digital A1" });
    expect(await within(section).findByText("EMPRESA SINTETICA LTDA:11222333000181")).toBeInTheDocument();
    expect(within(section).getByText("11.222.333/0001-81")).toBeInTheDocument();
    expect(within(section).getByText(/10\/01\/2027/u)).toBeInTheDocument();
    expect(within(section).getByText(/Faltam 31 dias para vencer/u)).toBeInTheDocument();
    expect(within(section).queryByRole("alert")).toBeNull();
    expect(within(section).getByRole("button", { name: "Substituir certificado" })).toBeInTheDocument();
  });

  it("FIX-O9 (b): remoção em andamento (do servidor) — avisa quem e quando pediu e oferece Concluir a remoção", async () => {
    const user = userEvent.setup();
    fake.statuses.set(ESTAB_MATRIZ, makeStatus({ certificate: makeCertificate(), daysToExpire: 31,
      removal: { status: "pendente", requestedAt: "2026-12-10T14:00:00.000Z", requestedByName: "Dona SINTETICA" } }));
    renderSection();
    const section = await screen.findByRole("region", { name: "Certificado digital A1" });
    const alert = await within(section).findByRole("alert");
    expect(alert).toHaveTextContent("Remoção do certificado em andamento");
    expect(alert).toHaveTextContent("Dona SINTETICA");
    expect(alert).toHaveTextContent(/10\/12\/2026/u);
    expect(within(section).queryByRole("button", { name: "Remover certificado" })).toBeNull();
    await user.click(within(section).getByRole("button", { name: "Concluir a remoção" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Remover o certificado" }));
    await waitFor(() => expect(fake.writes.some((write) => write.method === "DELETE")).toBe(true));
    expect(await within(section).findByText("Nenhum certificado enviado para Matriz.")).toBeInTheDocument();
  });

  it("FIX-O9 (18): enquanto a remoção está em andamento o diálogo não fecha (Voltar travado, Esc ignorado)", async () => {
    const user = userEvent.setup();
    fake.statuses.set(ESTAB_MATRIZ, makeStatus({ certificate: makeCertificate(), daysToExpire: 31 }));
    let release: (value: unknown) => void = () => undefined;
    fake.forced.set(`DELETE /api/fiscal/v2/certificates/${ESTAB_MATRIZ}`, () => new Promise((resolve) => { release = resolve; }));
    renderSection();
    const section = await screen.findByRole("region", { name: "Certificado digital A1" });
    await user.click(await within(section).findByRole("button", { name: "Remover certificado" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Remover o certificado" }));
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Voltar" })).toBeDisabled());
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    release({ success: true, data: { establishmentId: ESTAB_MATRIZ, certificateId: "cert-1", removedAt: "2026-12-10T15:00:00.000Z" } });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("FIX-O9 (18): o aviso \"certificado removido\" some quando um novo certificado é enviado", async () => {
    const user = userEvent.setup();
    fake.statuses.set(ESTAB_MATRIZ, makeStatus({ certificate: makeCertificate(), daysToExpire: 31 }));
    renderSection();
    const section = await screen.findByRole("region", { name: "Certificado digital A1" });
    await user.click(await within(section).findByRole("button", { name: "Remover certificado" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remover o certificado" }));
    expect(await within(section).findByText(/Certificado removido em/u)).toBeInTheDocument();
    await sendCertificate(user);
    expect(await within(section).findByText(/Certificado enviado\./u)).toBeInTheDocument();
    expect(within(section).queryByText(/Certificado removido em/u)).toBeNull();
  });

  it("vencimento perto: avisa com a próxima ação; vencido: diz que venceu", async () => {
    fake.statuses.set(ESTAB_MATRIZ, makeStatus({ certificate: makeCertificate(), daysToExpire: 12 }));
    const first = renderSection();
    expect(await screen.findByText(/Vence em 12 dias\. Envie o novo certificado antes do vencimento/u)).toBeInTheDocument();
    first.unmount();
    fake.statuses.set(ESTAB_MATRIZ, makeStatus({ certificate: makeCertificate({ notAfter: "2026-12-01T23:59:59.000Z" }), daysToExpire: -9, expired: true }));
    renderSection();
    expect(await screen.findByText(/Certificado vencido em 01\/12\/2026\. Envie um novo para voltar a emitir/u)).toBeInTheDocument();
  });

  it("envia o arquivo e a senha ao servidor; depois do envio a senha some da tela e nada fica guardado", async () => {
    const user = userEvent.setup();
    const { client } = renderSection();
    await sendCertificate(user);
    const done = await screen.findByRole("status");
    expect(done).toHaveTextContent("Certificado enviado");
    expect(done).toHaveTextContent("11.222.333/0001-81");
    // Contrato: estabelecimento, nome do arquivo, arquivo em base64, senha e chave de idempotência.
    expect(uploads()).toHaveLength(1);
    const body = uploads()[0]!.body as { establishmentId: string; filename: string; certificateBase64: string; password: string; idempotencyKey: string };
    expect(body).toMatchObject({ establishmentId: ESTAB_MATRIZ, filename: "empresa.pfx", password: CERT_PASSWORD });
    expect(body.certificateBase64).toBe(btoa(String.fromCharCode(...new Uint8Array(400).fill(7))));
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    // A senha não fica: nem no campo, nem no HTML, nem na URL, nem nos armazenamentos, nem no cache de consultas e envios.
    expect(screen.getByLabelText("Senha do certificado")).toHaveValue("");
    expect(document.body.innerHTML).not.toContain(CERT_PASSWORD);
    expect(window.location.href).not.toContain(CERT_PASSWORD);
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(CERT_PASSWORD);
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain(CERT_PASSWORD);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    expect(JSON.stringify(client.getQueryCache().getAll().map((query) => query.state.data))).not.toContain(CERT_PASSWORD);
    // A tela relê o certificado e passa a mostrar os metadados.
    expect(await screen.findByText("EMPRESA SINTETICA LTDA:11222333000181")).toBeInTheDocument();
  });

  it("senha errada: mostra o motivo do servidor, esvazia a senha e a nova tentativa vai com outra chave", async () => {
    const user = userEvent.setup();
    renderSection();
    await sendCertificate(user, "senha-errada");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("A senha do certificado não confere");
    expect(screen.getByLabelText("Senha do certificado")).toHaveValue("");
    expect(document.body.innerHTML).not.toContain("senha-errada");
    await user.type(screen.getByLabelText("Senha do certificado"), CERT_PASSWORD);
    await user.click(screen.getByRole("button", { name: "Enviar certificado" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Certificado enviado");
    const keys = uploads().map((write) => (write.body as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("rede caiu no envio: pede para tentar de novo e a nova tentativa usa a MESMA chave", async () => {
    const user = userEvent.setup();
    let attempts = 0;
    fake.forced.set("POST /api/fiscal/v2/certificates", () => {
      attempts += 1;
      if (attempts === 1) throw apiError(503, "FISCAL_PROVIDER_UNREACHABLE", "O emissor fiscal não respondeu. Nada foi gravado.");
      return { success: true, data: { certificate: makeCertificate() } };
    });
    renderSection();
    await sendCertificate(user);
    expect(await screen.findByRole("alert")).toHaveTextContent("O emissor fiscal não respondeu");
    await user.type(screen.getByLabelText("Senha do certificado"), CERT_PASSWORD);
    await user.click(screen.getByRole("button", { name: "Enviar certificado" }));
    await screen.findByRole("status");
    const keys = uploads().map((write) => (write.body as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
  });

  it("o servidor responde sem o certificado: mostra o erro com a próxima ação, em vez de limpar o formulário calado", async () => {
    const user = userEvent.setup();
    fake.forced.set("POST /api/fiscal/v2/certificates", () => ({ success: true, data: {} }));
    renderSection();
    await sendCertificate(user);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/não confirmou/u);
    expect(alert).toHaveTextContent(/confira.*lista.*tente de novo/iu);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("barra antes de chamar o servidor: sem arquivo, arquivo de outro tipo e sem senha", async () => {
    const user = userEvent.setup({ applyAccept: false });
    renderSection();
    await screen.findByLabelText("Arquivo do certificado (.pfx ou .p12)");
    await user.click(screen.getByRole("button", { name: "Enviar certificado" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Escolha o arquivo do certificado (.pfx ou .p12).");
    await user.upload(screen.getByLabelText("Arquivo do certificado (.pfx ou .p12)"), new File(["texto"], "certificado.txt", { type: "text/plain" }));
    await user.click(screen.getByRole("button", { name: "Enviar certificado" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("O arquivo precisa ser .pfx ou .p12.");
    await user.upload(screen.getByLabelText("Arquivo do certificado (.pfx ou .p12)"), pfx());
    await user.click(screen.getByRole("button", { name: "Enviar certificado" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Informe a senha do certificado.");
    expect(uploads()).toHaveLength(0);
  });

  it("clique duplo manda um envio só (o segundo clique chega com o primeiro ainda em andamento)", async () => {
    const user = userEvent.setup();
    let release: (value: unknown) => void = () => undefined;
    fake.forced.set("POST /api/fiscal/v2/certificates", () => new Promise((resolve) => { release = resolve; }));
    renderSection();
    await user.upload(await screen.findByLabelText("Arquivo do certificado (.pfx ou .p12)"), pfx());
    await user.type(screen.getByLabelText("Senha do certificado"), CERT_PASSWORD);
    const button = screen.getByRole("button", { name: "Enviar certificado" });
    await user.dblClick(button);
    await waitFor(() => expect(button).toBeDisabled());
    release({ success: true, data: { certificate: makeCertificate() } });
    await screen.findByRole("status");
    expect(uploads()).toHaveLength(1);
  });

  it("sem permissão de editar: vê o certificado, mas não o formulário de envio", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "edit"]] };
    fake.statuses.set(ESTAB_MATRIZ, makeStatus({ certificate: makeCertificate(), daysToExpire: 90 }));
    renderSection();
    expect(await screen.findByText("EMPRESA SINTETICA LTDA:11222333000181")).toBeInTheDocument();
    expect(screen.queryByLabelText("Senha do certificado")).toBeNull();
    expect(screen.getByText(/Só quem pode editar as configurações fiscais envia o certificado/u)).toBeInTheDocument();
  });

  it("erro ao ler: mostra a causa e Tentar de novo", async () => {
    const user = userEvent.setup();
    fake.forced.set(`GET /api/fiscal/v2/certificates/${ESTAB_MATRIZ}`, () => {
      throw apiError(500, "INTERNAL", "Erro interno do servidor.");
    });
    renderSection();
    expect(await screen.findByText("Erro interno do servidor.")).toBeInTheDocument();
    fake.forced.clear();
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("Nenhum certificado enviado para Matriz.")).toBeInTheDocument();
  });

  it("sem permissão para ver (403): explica e não mostra formulário", async () => {
    fake.forced.set(`GET /api/fiscal/v2/certificates/${ESTAB_MATRIZ}`, () => {
      throw apiError(403, "ACCESS_ACTION_DENIED", "O perfil de acesso não permite esta ação.");
    });
    renderSection();
    expect(await screen.findByText(/Sem permissão/u)).toBeInTheDocument();
    expect(screen.queryByLabelText("Senha do certificado")).toBeNull();
  });

  it("sem violações de acessibilidade (vazio, com erro e com certificado)", async () => {
    const user = userEvent.setup();
    renderSection();
    await screen.findByLabelText("Senha do certificado");
    await expectNoAxeViolations(document.body);
    await user.click(screen.getByRole("button", { name: "Enviar certificado" }));
    await screen.findByRole("alert");
    await expectNoAxeViolations(document.body);
    await waitFor(() => expect(screen.getByRole("button", { name: "Enviar certificado" })).toBeEnabled());
  });
});

describe("CertificateSection — remover o certificado A1 (F4-H2 TELAS, item 2)", () => {
  const removals = () => fake.writes.filter((write) => write.method === "DELETE");
  const withCertificate = () => fake.statuses.set(ESTAB_MATRIZ, makeStatus({ certificate: makeCertificate(), daysToExpire: 90 }));

  async function openRemoval(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole("button", { name: "Remover certificado" }));
    return screen.findByRole("dialog", { name: "Remover o certificado de Matriz?" });
  }

  it("explica a consequência antes de apagar e só chama o servidor depois de confirmar", async () => {
    const user = userEvent.setup();
    withCertificate();
    renderSection();
    const dialog = await openRemoval(user);
    expect(dialog).toHaveTextContent("A emissão de notas de Matriz para");
    expect(dialog).toHaveTextContent("até você enviar outro certificado");
    expect(removals()).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "Voltar" }));
    expect(removals()).toHaveLength(0);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("confirma: DELETE no estabelecimento certo e só diz 'removido' com o removedAt do servidor", async () => {
    const user = userEvent.setup();
    withCertificate();
    renderSection();
    const dialog = await openRemoval(user);
    await user.click(within(dialog).getByRole("button", { name: "Remover o certificado" }));
    const done = await screen.findByRole("status");
    expect(done).toHaveTextContent("Certificado removido em 10/12/2026");
    expect(done).toHaveTextContent("até você enviar outro certificado");
    expect(removals()).toHaveLength(1);
    expect(removals()[0]!.path).toBe(`/api/fiscal/v2/certificates/${ESTAB_MATRIZ}`);
    expect(await screen.findByText("Nenhum certificado enviado para Matriz.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remover certificado" })).toBeNull();
  });

  it("resposta sem removedAt: não afirma que removeu e diz para conferir", async () => {
    const user = userEvent.setup();
    withCertificate();
    fake.forced.set(`DELETE /api/fiscal/v2/certificates/${ESTAB_MATRIZ}`, () => ({ success: true, data: {} }));
    renderSection();
    const dialog = await openRemoval(user);
    await user.click(within(dialog).getByRole("button", { name: "Remover o certificado" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/não confirmou/u);
    expect(screen.queryByText(/Certificado removido/u)).toBeNull();
  });

  it("clique duplo em remover manda uma só chamada", async () => {
    const user = userEvent.setup();
    withCertificate();
    let release: (value: unknown) => void = () => undefined;
    fake.forced.set(`DELETE /api/fiscal/v2/certificates/${ESTAB_MATRIZ}`, () => new Promise((resolve) => { release = resolve; }));
    renderSection();
    const dialog = await openRemoval(user);
    await user.dblClick(within(dialog).getByRole("button", { name: "Remover o certificado" }));
    expect(removals()).toHaveLength(1);
    release({ success: true, data: { establishmentId: ESTAB_MATRIZ, certificateId: "cert-1", removedAt: "2026-12-10T15:00:00.000Z" } });
    await screen.findByRole("status");
  });

  it("notas em envio ou incertas (CERTIFICATE_REMOVAL_PENDING_DOCUMENTS): diz o que fazer e leva à lista de notas", async () => {
    const user = userEvent.setup();
    withCertificate();
    fake.forced.set(`DELETE /api/fiscal/v2/certificates/${ESTAB_MATRIZ}`, () => { throw apiError(409, "CERTIFICATE_REMOVAL_PENDING_DOCUMENTS", "Há 2 notas em envio ou com situação incerta."); });
    renderSection();
    const dialog = await openRemoval(user);
    await user.click(within(dialog).getByRole("button", { name: "Remover o certificado" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("Há 2 notas em envio ou com situação incerta.");
    expect(alert).toHaveTextContent(/Espere a conclusão/u);
    expect(within(alert).getByRole("link", { name: "Ver as notas" })).toHaveAttribute("href", "/dashboard/fiscal");
  });

  it("emissão automática ligada (CERTIFICATE_REMOVAL_AUTO_ISSUE_ENABLED): link para desligar a emissão automática", async () => {
    const user = userEvent.setup();
    withCertificate();
    fake.forced.set(`DELETE /api/fiscal/v2/certificates/${ESTAB_MATRIZ}`, () => { throw apiError(409, "CERTIFICATE_REMOVAL_AUTO_ISSUE_ENABLED", "A emissão automática está ligada para Matriz."); });
    renderSection();
    const dialog = await openRemoval(user);
    await user.click(within(dialog).getByRole("button", { name: "Remover o certificado" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("A emissão automática está ligada para Matriz.");
    expect(within(alert).getByRole("link", { name: "Desligar a emissão automática" })).toHaveAttribute("href", `/dashboard/configuracoes/fiscal?estabelecimento=${ESTAB_MATRIZ}#emissao-automatica`);
  });

  it("emissor sem a remoção (CERTIFICATE_REMOVAL_UNAVAILABLE): manda substituir por outro certificado", async () => {
    const user = userEvent.setup();
    withCertificate();
    fake.forced.set(`DELETE /api/fiscal/v2/certificates/${ESTAB_MATRIZ}`, () => { throw apiError(409, "CERTIFICATE_REMOVAL_UNAVAILABLE", "O emissor não permite apagar o certificado."); });
    renderSection();
    const dialog = await openRemoval(user);
    await user.click(within(dialog).getByRole("button", { name: "Remover o certificado" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("O emissor não permite apagar o certificado.");
    expect(alert).toHaveTextContent(/substitua por outro certificado/iu);
  });

  it("emissor não confirmou (CERTIFICATE_REMOVAL_NOT_CONFIRMED): não afirma remoção e manda conferir e tentar de novo", async () => {
    const user = userEvent.setup();
    withCertificate();
    fake.forced.set(`DELETE /api/fiscal/v2/certificates/${ESTAB_MATRIZ}`, () => { throw apiError(502, "CERTIFICATE_REMOVAL_NOT_CONFIRMED", "O emissor não confirmou a remoção."); });
    renderSection();
    const dialog = await openRemoval(user);
    await user.click(within(dialog).getByRole("button", { name: "Remover o certificado" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("O emissor não confirmou a remoção.");
    expect(alert).toHaveTextContent(/confira.*tente de novo/iu);
    expect(screen.queryByText(/Certificado removido/u)).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Remover o certificado" })).toBeEnabled();
  });

  it("só quem aprova remove: sem aprovar, o botão não existe", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "approve"]] };
    withCertificate();
    renderSection();
    expect(await screen.findByText("EMPRESA SINTETICA LTDA:11222333000181")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remover certificado" })).toBeNull();
  });

  it("sem certificado: não há o que remover", async () => {
    renderSection();
    await screen.findByText("Nenhum certificado enviado para Matriz.");
    expect(screen.queryByRole("button", { name: "Remover certificado" })).toBeNull();
  });

  it("sem violações de acessibilidade com o diálogo de remoção aberto", async () => {
    const user = userEvent.setup();
    withCertificate();
    renderSection();
    await openRemoval(user);
    await expectNoAxeViolations(document.body);
    setViewport(390);
    await expectNoAxeViolations(document.body);
  });
});