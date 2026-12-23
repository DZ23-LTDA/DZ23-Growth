import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccessResource, EffectiveAccess } from "../../../backend/shared/src/access-control";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, setViewport } from "@/test/parties";

import type { DatasetFilterInfo } from "./api-builder";
import { ACCESS_DONO, renderBuilder, serveApi, type FakeCall, type FakeHandler } from "./test-utils-builder";

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));

let profile: EffectiveAccess | null = ACCESS_DONO;
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...original, useAccess: () => ({ access: profile, status: "ready" as const, can: (resource: Parameters<typeof original.canAccess>[1], action?: Parameters<typeof original.canAccess>[2]) => original.canAccess(profile, resource, action) }) };
});

import { CadastroFilterField, cadastroSourceOf } from "./CadastroFilter";

/** F6-F2B ponto 1: filtros por cadastro editáveis, com os seletores que o app já tem (SearchPicker: busca no servidor, teclado, leitor de tela, 390 px). */
const SCOPES = { bankAccountIds: "all", costCenterIds: "all" } as const;
const profileWith = (...resources: AccessResource[]): EffectiveAccess => ({
  profileId: "p-x", profileName: "Perfil SINTETICO", isOwner: false, scopes: SCOPES, grants: resources.map((resource) => ({ resource, actions: ["view"], ownOnly: false })),
});

const CLIENTE = (key = "cliente", label = "Clientes"): DatasetFilterInfo => ({ key, label, kind: "em_lista", valueType: "uuid" });
const MARIA = "11111111-1111-4111-8111-111111111111";
const JOAO = "22222222-2222-4222-8222-222222222222";

let calls: FakeCall[] = [];
function serve(extra: Record<string, FakeHandler> = {}) {
  calls = serveApi(apiMock(http), {
    "GET /api/parties": ({ query }) => ({ items: [{ id: MARIA, name: "Maria SINTETICO", tradeName: "Maria Modas SINTETICO" }, { id: JOAO, name: "João SINTETICO" }].filter((p) => p.name.toLowerCase().includes((query.q ?? "").toLowerCase())), total: 2 }),
    "GET /api/parties/:id": ({ params }) => ({ id: params.id, name: params.id === MARIA ? "Maria SINTETICO" : "João SINTETICO", tradeName: params.id === MARIA ? "Maria Modas SINTETICO" : undefined }),
    "GET /api/salespeople": () => ({ items: [{ id: "v-ana", name: "Ana SINTETICO" }, { id: "v-bia", name: "Bia SINTETICO" }] }),
    "GET /api/business-units": () => ({ items: [{ id: "u-1", name: "Loja Centro SINTETICO" }] }),
    ...extra,
  });
}
const calledPaths = () => calls.map((call) => `${call.method} ${call.path}`);

function Harness({ info, initial = [], initialLabels = {}, onChange }: { info: DatasetFilterInfo; initial?: string[]; initialLabels?: Record<string, string>; onChange?: (value: { values: string[]; labels: Record<string, string> }) => void }) {
  const [state, setState] = useState({ values: initial, labels: initialLabels });
  return <CadastroFilterField info={info} selected={state.values} labels={state.labels} onChange={(next) => { setState(next); onChange?.(next); }} />;
}

beforeEach(() => {
  Object.values(http).forEach((fn) => fn.mockReset());
  profile = ACCESS_DONO;
  setViewport(1280);
});

describe("cadastroSourceOf — quais chaves de filtro por cadastro a tela sabe montar", () => {
  it("cliente, fornecedor, pessoa, produto, vendedor, depósito, unidade e centro de custo; qualquer outra não", () => {
    for (const key of ["cliente", "fornecedor", "pessoa", "produto", "vendedor", "deposito", "unidade", "centro_custo"]) expect(cadastroSourceOf(key)).toBeDefined();
    expect(cadastroSourceOf("outra_coisa")).toBeUndefined();
  });
});

describe("CadastroFilterField — buscar no servidor e escolher", () => {
  it("clientes: digitar busca no servidor (papel 'customer', só ativos); escolher mostra o nome e entrega o id, sem texto solto", async () => {
    serve();
    const onChange = vi.fn();
    renderBuilder(<Harness info={CLIENTE()} onChange={onChange} />);
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: /Clientes/u }), "mar");
    const list = await screen.findByRole("list", { name: /Clientes encontrados/u });
    expect(calls.find((call) => call.path === "/api/parties")?.query).toMatchObject({ role: "customer", q: "mar", active: "true" });
    await user.click(within(list).getByRole("button", { name: /Maria Modas SINTETICO/u }));
    expect(onChange).toHaveBeenLastCalledWith({ values: [MARIA], labels: { [MARIA]: "Maria Modas SINTETICO" } });
    const chosen = screen.getByRole("list", { name: "Clientes no filtro" });
    expect(within(chosen).getByText("Maria Modas SINTETICO")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: /Clientes/u })).toHaveValue("");
  });

  it("teclado: Tab chega ao resultado e Enter escolhe; Remover tira do filtro", async () => {
    serve();
    const onChange = vi.fn();
    renderBuilder(<Harness info={CLIENTE()} onChange={onChange} />);
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: /Clientes/u }), "joão");
    await screen.findByRole("list", { name: /Clientes encontrados/u });
    await user.tab();
    expect(screen.getByRole("button", { name: /João SINTETICO/u })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onChange).toHaveBeenLastCalledWith({ values: [JOAO], labels: { [JOAO]: "João SINTETICO" } });
    await user.click(screen.getByRole("button", { name: "Remover João SINTETICO do filtro Clientes" }));
    expect(onChange).toHaveBeenLastCalledWith({ values: [], labels: {} });
  });

  it("o mesmo cliente não entra duas vezes", async () => {
    serve();
    renderBuilder(<Harness info={CLIENTE()} initial={[MARIA]} initialLabels={{ [MARIA]: "Maria Modas SINTETICO" }} />);
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: /Clientes/u }), "mar");
    await user.click(await screen.findByRole("button", { name: /^Maria Modas SINTETICO/u }));
    expect(within(screen.getByRole("list", { name: "Clientes no filtro" })).getAllByRole("listitem")).toHaveLength(1);
  });

  it("fornecedor usa o papel 'supplier'; 'pessoa' (títulos) busca só nos papéis que o perfil vê", async () => {
    profile = profileWith("suppliers", "customers");
    serve();
    const first = renderBuilder(<Harness info={CLIENTE("fornecedor", "Fornecedores")} />);
    await userEvent.setup().type(screen.getByRole("textbox", { name: /Fornecedores/u }), "ma");
    await waitFor(() => expect(calls.some((call) => call.path === "/api/parties" && call.query.role === "supplier")).toBe(true));
    first.unmount();

    profile = profileWith("suppliers");
    serve();
    renderBuilder(<Harness info={CLIENTE("pessoa", "Clientes ou fornecedores")} />);
    await userEvent.setup().type(screen.getByRole("textbox", { name: /Clientes ou fornecedores/u }), "ma");
    await waitFor(() => expect(calls.some((call) => call.path === "/api/parties")).toBe(true));
    expect(calls.filter((call) => call.path === "/api/parties").every((call) => call.query.role === "supplier")).toBe(true);
  });

  it("vendedores e unidades: a lista pequena vem do servidor e o texto só filtra", async () => {
    profile = profileWith("sales");
    serve();
    renderBuilder(<Harness info={CLIENTE("vendedor", "Vendedores")} />);
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: /Vendedores/u }), "bi");
    expect(await screen.findByRole("button", { name: /Bia SINTETICO/u })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Ana SINTETICO/u })).toBeNull();
    expect(calledPaths()).toContain("GET /api/salespeople");
  });

  it("produto: busca no catálogo no servidor com o nome e o SKU", async () => {
    profile = profileWith("products");
    serve({ "GET /api/catalog/items": () => ({ items: [{ id: "p-1", name: "Camisa SINTETICO", sku: "CAM-1" }], total: 1, page: 1, pageSize: 20 }) });
    renderBuilder(<Harness info={CLIENTE("produto", "Produtos")} />);
    await userEvent.setup().type(screen.getByRole("textbox", { name: /Produtos/u }), "cam");
    const option = await screen.findByRole("button", { name: /Camisa SINTETICO/u });
    expect(option).toHaveTextContent("CAM-1");
    expect(calls.find((call) => call.path === "/api/catalog/items")?.query).toMatchObject({ q: "cam", active: "true" });
  });
});

describe("CadastroFilterField — o que já estava salvo", () => {
  it("o nome vem do servidor pelo id; cadastro que o acesso não alcança aparece com aviso e continua no filtro", async () => {
    serve({ "GET /api/parties/:id": ({ params }) => { if (params.id === JOAO) throw apiError(404, "NOT_FOUND", "x"); return { id: MARIA, name: "Maria SINTETICO", tradeName: "Maria Modas SINTETICO" }; } });
    const onChange = vi.fn();
    renderBuilder(<Harness info={CLIENTE()} initial={[MARIA, JOAO]} onChange={onChange} />);
    const chosen = await screen.findByRole("list", { name: "Clientes no filtro" });
    expect(await within(chosen).findByText("Maria Modas SINTETICO")).toBeInTheDocument();
    expect(await within(chosen).findByText("Cadastro inativo ou que o seu acesso não mostra")).toBeInTheDocument();
    expect(screen.getByText(/continuam valendo/u)).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("sem acesso ao cadastro (clientes): nada é listado nem buscado, o filtro salvo aparece com aviso, é preservado e pode ser removido de propósito", async () => {
    profile = profileWith("reports");
    serve();
    const onChange = vi.fn();
    renderBuilder(<Harness info={CLIENTE()} initial={[MARIA, JOAO]} onChange={onChange} />);
    expect(screen.getByText(/não tem acesso a este cadastro/iu)).toBeInTheDocument();
    expect(screen.getByText("2 cadastros no filtro")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /Clientes/u })).toBeNull();
    expect(screen.getByText(/continua valendo/u)).toBeInTheDocument();
    expect(calls.filter((call) => call.path.startsWith("/api/parties"))).toHaveLength(0);
    expect(onChange).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole("button", { name: "Remover o filtro Clientes" }));
    expect(onChange).toHaveBeenLastCalledWith({ values: [], labels: {} });
  });

  it("sem acesso e sem nada salvo: nada aparece (nem campo nem aviso), para não encher o construtor de recados", () => {
    profile = profileWith("reports");
    serve();
    const { container } = renderBuilder(<Harness info={CLIENTE()} />);
    expect(container).toBeEmptyDOMElement();
    expect(calls.filter((call) => call.path.startsWith("/api/parties"))).toHaveLength(0);
  });
});

describe("CadastroFilterField — busca com erro, limite e 390 px", () => {
  it("erro da busca: mensagem em português e a pessoa pode tentar de novo digitando", async () => {
    serve({ "GET /api/parties": () => { throw apiError(500, "INTERNAL", "falhou"); } });
    renderBuilder(<Harness info={CLIENTE()} />);
    await userEvent.setup().type(screen.getByRole("textbox", { name: /Clientes/u }), "ma");
    expect(await screen.findByText(/Não foi possível buscar agora/u)).toBeInTheDocument();
  });

  it("no máximo 100 cadastros por filtro (limite do servidor): ao chegar, a busca some e o aviso diz o porquê", () => {
    serve();
    const ids = Array.from({ length: 100 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
    renderBuilder(<Harness info={CLIENTE()} initial={ids} initialLabels={Object.fromEntries(ids.map((id, index) => [id, `Cliente ${index} SINTETICO`]))} />);
    expect(screen.queryByRole("textbox", { name: /Clientes/u })).toBeNull();
    expect(screen.getByText(/até 100 cadastros/u)).toBeInTheDocument();
  });

  it("390 px e acessibilidade: com busca aberta e itens no filtro", async () => {
    setViewport(390);
    serve();
    const { container } = renderBuilder(<Harness info={CLIENTE()} initial={[MARIA]} initialLabels={{ [MARIA]: "Maria Modas SINTETICO" }} />);
    await userEvent.setup().type(screen.getByRole("textbox", { name: /Clientes/u }), "jo");
    await screen.findByRole("list", { name: /Clientes encontrados/u });
    await expectNoAxeViolations(container);
  });
});
