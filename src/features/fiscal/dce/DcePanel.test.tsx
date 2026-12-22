import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, setViewport } from "@/test/parties";

import { ESTAB_MATRIZ, PESSOA_PADARIA, makeModels, renderFiscal } from "../test-utils";
import {
  DCE_HASH, DECLARATION_ID, bindUtilityApi, callsTo, makeDce, makeDcePreview, makeDeclaration, newUtilityFake, settle, type UtilityFake,
} from "../utility/utility-test-support";
import { DcePanel } from "./DcePanel";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
let fake: UtilityFake;
const issueCalls = () => mockedApi.post.mock.calls.filter((call) => call[0] === "/api/fiscal/v2/documents");
const createCalls = () => callsTo(fake, "POST", /\/dce\/declarations$/u);
const STEP = "Emissão própria: só para empresa (CNPJ) não contribuinte do ICMS (Anexo III, item 1.3); sem cadastro prévio, com certificado digital válido da empresa.";

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = {};
  setViewport(1280);
  fake = newUtilityFake();
  fake.fiscal.models = makeModels("comercio", "loja_virtual");
  bindUtilityApi(api, fake);
});

const user = () => userEvent.setup();

async function openPreview() {
  await user().click(await screen.findByRole("button", { name: "Prévia e emitir DC-e" }));
  return screen.findByRole("dialog", { name: /Emitir DC-e/u });
}

describe("DcePanel — declarações de conteúdo (F4-M8b)", () => {
  it("lista a declaração com o total e avisa que a DC-e não substitui a nota fiscal", async () => {
    renderFiscal(<DcePanel />);
    expect(await screen.findByRole("heading", { name: "Declarações de conteúdo (DC-e)" })).toBeInTheDocument();
    const item = await screen.findByRole("listitem", { name: "Declaração de 09/12/2026" });
    expect(within(item).getByText(/R\$\s*75,00/u)).toBeInTheDocument();
    expect(within(item).getByText(/Padaria Sol/u)).toBeInTheDocument();
    expect(screen.getByRole("note", { name: "A DC-e não é nota fiscal" })).toHaveTextContent(/não substitui nem desobriga a nota fiscal/u);
  });

  it("estados: carregando, vazio com o próximo passo, erro com Tentar de novo e sem permissão", async () => {
    fake.declarations = [];
    const first = renderFiscal(<DcePanel />);
    expect(screen.getByText("Carregando as declarações…")).toBeInTheDocument();
    expect(await screen.findByText("Nenhuma declaração de conteúdo ainda")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Nova declaração" })).toBeInTheDocument();
    first.unmount();

    let failing = true;
    fake.forced.set("GET /api/fiscal/v2/dce/declarations", () => {
      if (failing) throw apiError(500, "INTERNAL", "O servidor não respondeu.");
      return { success: true, data: { items: [makeDeclaration()], total: 1 } };
    });
    const second = renderFiscal(<DcePanel />);
    expect(await screen.findByText("Não foi possível carregar as declarações")).toBeInTheDocument();
    failing = false;
    await user().click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("listitem", { name: "Declaração de 09/12/2026" })).toBeInTheDocument();
    second.unmount();

    fake.forced.set("GET /api/fiscal/v2/dce/declarations", () => {
      throw apiError(403, "ACCESS_ACTION_DENIED", "Seu perfil não permite.");
    });
    renderFiscal(<DcePanel />);
    expect(await screen.findByText(/perfil de acesso não inclui as notas fiscais/u)).toBeInTheDocument();
  });

  it("cria a declaração mandando centavos inteiros e quantidade em texto, sem conta no navegador", async () => {
    const u = user();
    renderFiscal(<DcePanel />);
    await u.click(await screen.findByRole("button", { name: "Nova declaração" }));
    const dialog = await screen.findByRole("dialog", { name: "Nova declaração de conteúdo" });
    await u.selectOptions(within(dialog).getByLabelText("Quem assina a DC-e"), "proprio");
    await u.selectOptions(within(dialog).getByLabelText("Destinatário"), PESSOA_PADARIA);
    fireEvent.change(within(dialog).getByLabelText("Data do fato"), { target: { value: "2026-12-09" } });
    await u.type(within(dialog).getByLabelText("Descrição do item 1"), "Caixa de livros");
    await u.type(within(dialog).getByLabelText("Quantidade do item 1"), "2,5");
    await u.type(within(dialog).getByLabelText("Valor unitário do item 1 (R$)"), "12,50");
    await u.selectOptions(within(dialog).getByLabelText("Transporte"), "correios");
    await u.click(within(dialog).getByRole("button", { name: "Salvar declaração" }));
    await waitFor(() => expect(createCalls()).toHaveLength(1));
    const body = createCalls()[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({
      establishmentId: ESTAB_MATRIZ, emitterRole: "proprio", senderPartyId: null, recipientPartyId: PESSOA_PADARIA, factDate: "2026-12-09",
      items: [{ description: "Caixa de livros", quantityDec: "2.5", unitValueCents: 1250 }], transport: { mode: "correios", carrierCnpj: null },
    });
    expect(typeof (body.items as Array<{ quantityDec: unknown }>)[0]!.quantityDec).toBe("string");
    expect(await screen.findByRole("status")).toHaveTextContent(/Declaração salva/u);
  });

  it("regra do leiaute recusada pelo servidor aparece com a fonte, no próprio diálogo", async () => {
    fake.forced.set("POST /api/fiscal/v2/dce/declarations", () => {
      throw apiError(422, "DCE_DECLARATION_INVALID", "A declaração de conteúdo tem dados que o leiaute da DC-e não aceita.", {
        issues: [{ code: "DCE_SENDER_ICMS_TAXPAYER", field: "rem", severity: "erro", message: "O remetente é contribuinte do ICMS: emita nota fiscal.", source: "Manual DC-e Anexo I, regra C02-30" }],
      });
    });
    const u = user();
    renderFiscal(<DcePanel />);
    await u.click(await screen.findByRole("button", { name: "Nova declaração" }));
    const dialog = await screen.findByRole("dialog", { name: "Nova declaração de conteúdo" });
    await u.selectOptions(within(dialog).getByLabelText("Destinatário"), PESSOA_PADARIA);
    fireEvent.change(within(dialog).getByLabelText("Data do fato"), { target: { value: "2026-12-09" } });
    await u.type(within(dialog).getByLabelText("Descrição do item 1"), "Caixa de livros");
    await u.type(within(dialog).getByLabelText("Quantidade do item 1"), "1");
    await u.type(within(dialog).getByLabelText("Valor unitário do item 1 (R$)"), "10");
    await u.click(within(dialog).getByRole("button", { name: "Salvar declaração" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("O remetente é contribuinte do ICMS: emita nota fiscal.");
    expect(alert).toHaveTextContent("Fonte: Manual DC-e Anexo I, regra C02-30");
  });

  it("campo obrigatório vazio não chega ao servidor", async () => {
    const u = user();
    renderFiscal(<DcePanel />);
    await u.click(await screen.findByRole("button", { name: "Nova declaração" }));
    const dialog = await screen.findByRole("dialog", { name: "Nova declaração de conteúdo" });
    await u.click(within(dialog).getByRole("button", { name: "Salvar declaração" }));
    expect(await within(dialog).findByText("Escolha o destinatário.")).toBeInTheDocument();
    expect(within(dialog).getByText("Descreva o item 1.")).toBeInTheDocument();
    expect(createCalls()).toHaveLength(0);
  });

  it("FIX-O9 (19): sem estabelecimento ativo o Salvar avisa (não fica mudo)", async () => {
    fake.fiscal.establishments = [];
    const u = user();
    renderFiscal(<DcePanel />);
    await u.click(await screen.findByRole("button", { name: "Nova declaração" }));
    const dialog = await screen.findByRole("dialog", { name: "Nova declaração de conteúdo" });
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Salvar declaração" })).toBeEnabled());
    await u.click(within(dialog).getByRole("button", { name: "Salvar declaração" }));
    expect(await within(dialog).findByText("Escolha o estabelecimento que emite.")).toBeInTheDocument();
    expect(createCalls()).toHaveLength(0);
  });

  it("FIX-O9 (19): enquanto os estabelecimentos carregam o Salvar fica bloqueado", async () => {
    fake.forced.set("GET /api/establishments", () => new Promise(() => undefined));
    const u = user();
    renderFiscal(<DcePanel />);
    await u.click(await screen.findByRole("button", { name: "Nova declaração" }));
    const dialog = await screen.findByRole("dialog", { name: "Nova declaração de conteúdo" });
    expect(within(dialog).getByRole("button", { name: "Salvar declaração" })).toBeDisabled();
  });

  it("FIX-O9 (27): enquanto a DC-e da declaração não foi lida, Editar não aparece", async () => {
    fake.forced.set("GET /api/fiscal/v2/documents", () => new Promise(() => undefined));
    renderFiscal(<DcePanel />);
    const item = await screen.findByRole("listitem");
    expect(within(item).queryByRole("button", { name: "Editar declaração" })).toBeNull();
  });

  it("declaração com DC-e emitida fica travada: sem Editar, e o 409 do servidor é explicado", async () => {
    fake.declarations = [makeDeclaration({ locked: true })];
    fake.fiscal.documents = [makeDce({ origin: { kind: "declaracao_conteudo", id: DECLARATION_ID } })];
    renderFiscal(<DcePanel />);
    const item = await screen.findByRole("listitem", { name: "Declaração de 09/12/2026" });
    expect(within(item).getByText(/DC-e emitida: a declaração não pode mais ser alterada/u)).toBeInTheDocument();
    expect(within(item).queryByRole("button", { name: "Editar declaração" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Prévia e emitir DC-e" })).toBeNull();
    expect(await within(item).findByText("Autorizada")).toBeInTheDocument();
  });

  it("editar manda a troca de conteúdo e o 409 de declaração travada mostra a mensagem do servidor", async () => {
    fake.forced.set(`PUT /api/fiscal/v2/dce/declarations/${DECLARATION_ID}`, () => {
      throw apiError(409, "DCE_DECLARATION_LOCKED", "Esta declaração já tem uma DC-e emitida e não pode mais ser alterada. Crie uma declaração nova.");
    });
    const u = user();
    renderFiscal(<DcePanel />);
    await u.click(await screen.findByRole("button", { name: "Editar declaração" }));
    const dialog = await screen.findByRole("dialog", { name: "Editar declaração de conteúdo" });
    expect(within(dialog).getByLabelText("Descrição do item 1")).toHaveValue("Livros usados");
    await u.click(within(dialog).getByRole("button", { name: "Salvar declaração" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/já tem uma DC-e emitida/u);
  });

  it("FIX-O16: emissor fora do ar mostra 'não foi possível confirmar agora' (não 'credenciamento pendente') e não deixa emitir", async () => {
    fake.dcePreview = makeDcePreview({ canEmit: false, role: { role: "proprio", credentialed: null, emitterUnavailable: true, step: null } });
    renderFiscal(<DcePanel />);
    const dialog = await openPreview();
    expect(await within(dialog).findByText("Não foi possível confirmar agora com o emissor")).toBeInTheDocument();
    expect(within(dialog).queryByText("Credenciamento da DC-e pendente")).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Conferir de novo" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Confirmar e emitir" })).toBeNull();
    expect(issueCalls()).toHaveLength(0);
  });

  it("DC-e sem credenciamento mostra o passo a passo e não deixa emitir", async () => {
    fake.dcePreview = makeDcePreview({ canEmit: false, role: { role: "proprio", credentialed: null, step: STEP } });
    renderFiscal(<DcePanel />);
    const dialog = await openPreview();
    expect(await within(dialog).findByText("Credenciamento da DC-e pendente")).toBeInTheDocument();
    expect(within(dialog).getByText(/Anexo III, item 1\.3/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Confirmar e emitir" })).toBeNull();
    expect(issueCalls()).toHaveLength(0);
  });

  it("erro de regra na prévia bloqueia a emissão e mostra a fonte", async () => {
    fake.dcePreview = makeDcePreview({
      canEmit: false,
      issues: [{ code: "DCE_ITEM_NCM_INVALID", field: "det[1].prod.NCM", severity: "erro", message: "O NCM do item 1 não é válido.", source: "Manual DC-e Anexo I, I02" }],
    });
    renderFiscal(<DcePanel />);
    const dialog = await openPreview();
    expect(await within(dialog).findByText("O NCM do item 1 não é válido.")).toBeInTheDocument();
    expect(within(dialog).getByText(/Fonte: Manual DC-e Anexo I, I02/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Confirmar e emitir" })).toBeNull();
  });

  it("R-27-25: DC-e que a trava não deixa sair mostra o aviso do servidor e não oferece emitir", async () => {
    const notice = "Este documento (DC-e) não vai sair pelo DZ23: a data da operação é 31/12/2026, a nota sairia em 04/01/2027. Fale com o seu contador.";
    fake.dcePreview = makeDcePreview({ canEmit: false, warnings: [notice] });
    renderFiscal(<DcePanel />);
    const dialog = await openPreview();
    expect(within(await within(dialog).findByRole("list", { name: "Avisos" })).getByText(notice)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Confirmar e emitir" })).toBeNull();
  });

  it("prévia da DC-e mostra o resumo do servidor e manda o previewHash; documentos mascarados", async () => {
    renderFiscal(<DcePanel />);
    const dialog = await openPreview();
    expect(await within(dialog).findByText(/Livros usados/u)).toBeInTheDocument();
    expect(within(dialog).getByText("***.456.789-**")).toBeInTheDocument();
    expect(within(dialog).getByText(/não substitui nem desobriga a nota fiscal/u)).toBeInTheDocument();
    await user().click(within(dialog).getByRole("button", { name: "Confirmar e emitir" }));
    await waitFor(() => expect(issueCalls()).toHaveLength(1));
    const [, body, options] = issueCalls()[0]!;
    expect(body).toMatchObject({ type: "dce", previewHash: DCE_HASH, establishmentId: ESTAB_MATRIZ, origin: { kind: "declaracao_conteudo", id: DECLARATION_ID } });
    const key = (body as { idempotencyKey: string }).idempotencyKey;
    expect((options as { idempotencyKey?: string }).idempotencyKey).toBe(key);
    expect(await within(dialog).findByRole("status", { name: "Situação da nota" })).toHaveTextContent("Processando…");
    expect(within(dialog).queryByText("Autorizada")).toBeNull();
    await settle();
  });

  it("papel não credenciado na emissão (409) mostra a mensagem e o passo do servidor", async () => {
    fake.forced.set("POST /api/fiscal/v2/documents", () => {
      throw apiError(409, "FISCAL_CAPABILITY_UNAVAILABLE", "Credenciamento da DC-e pendente: o emissor ainda não confirmou que esta empresa pode emitir a DC-e no papel \"proprio\".", { step: STEP });
    });
    renderFiscal(<DcePanel />);
    const dialog = await openPreview();
    await user().click(await within(dialog).findByRole("button", { name: "Confirmar e emitir" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/Credenciamento da DC-e pendente/u);
  });

  it("390 px sem rolagem horizontal e sem violação de acessibilidade", async () => {
    setViewport(390);
    const u = user();
    renderFiscal(<DcePanel />);
    await u.click(await screen.findByRole("button", { name: "Nova declaração" }));
    const dialog = await screen.findByRole("dialog", { name: "Nova declaração de conteúdo" });
    expect(within(dialog).getByLabelText("Quem assina a DC-e")).toBeInTheDocument();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    await expectNoAxeViolations(document.body);
  });

  it("prévia em 390 px também passa no axe", async () => {
    setViewport(390);
    renderFiscal(<DcePanel />);
    const dialog = await openPreview();
    await within(dialog).findByText(/Livros usados/u);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    await expectNoAxeViolations(document.body);
  });
});
