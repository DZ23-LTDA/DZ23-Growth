import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EffectiveAccess } from "../../../backend/shared/src/access-control";
import { apiError, apiMock } from "@/test/parties";
import type { MembershipRole } from "@/types/tenant";

import { useBuilderAccess, useDefinitions } from "./api-builder";
import {
  ACCESS_DONO, ACCESS_FINANCEIRO, ACCESS_PERSONALIZADO, ACCESS_SOMENTE_LEITURA, READ_PERMISSIONS, WRITE_PERMISSIONS, renderBuilder, serveApi, setServerPermissions, setServerProfile, definitionView,
} from "./test-utils-builder";

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));

let profile: EffectiveAccess | null = ACCESS_DONO;
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...original, useAccess: () => ({ access: profile, status: "ready" as const, can: (resource: Parameters<typeof original.canAccess>[1], action?: Parameters<typeof original.canAccess>[2]) => original.canAccess(profile, resource, action) }) };
});

/**
 * F6-F2B ponto 3, fechado na JUNCAO-W6: os botões de gravar, editar, arquivar e compartilhar seguem o que o SERVIDOR responde em
 * `capabilities` (papel da empresa e perfil decididos lá), nunca o rótulo `membership.role` do navegador nem uma conta de perfil na tela.
 */
const MINE = definitionView();
const OTHERS = definitionView({ id: "d9d9d9d9-9999-4999-8999-999999999999", isMine: false, ownerId: "usuario-9", visibility: "empresa" });
function Probe() {
  const access = useBuilderAccess();
  const items = useDefinitions(access.canView).data;
  const mine = items?.find((item) => item.id === MINE.id)?.capabilities;
  const others = items?.find((item) => item.id === OTHERS.id)?.capabilities;
  return (
    <ul>
      <li>status:{access.status}</li>
      <li>criar:{String(access.canCreate)}</li>
      <li>visao:{String(access.canSaveViews)}</li>
      <li>compartilhar:{String(mine?.share === true)}</li>
      <li>editar-meu:{String(mine?.edit === true)}</li>
      <li>arquivar-alheio:{String(others?.archive === true)}</li>
    </ul>
  );
}
function probe(access: EffectiveAccess | null, permissions: readonly string[], role: MembershipRole = "owner") {
  profile = access;
  setServerProfile(access);
  serveApi(apiMock(http), { "GET /api/reports/definitions": () => ({ items: [MINE, OTHERS] }) });
  setServerPermissions(permissions);
  return renderBuilder(<Probe />, { role });
}

beforeEach(() => {
  Object.values(http).forEach((fn) => fn.mockReset());
  profile = ACCESS_DONO;
});

describe("useBuilderAccess — permissão real do servidor", () => {
  it("papel de gravação no servidor + perfil com tudo: cria, salva visão, compartilha, edita e arquiva", async () => {
    probe(ACCESS_PERSONALIZADO, WRITE_PERMISSIONS);
    await screen.findByText("status:ready");
    for (const text of ["criar:true", "visao:true", "compartilhar:true", "editar-meu:true", "arquivar-alheio:true"]) expect(screen.getByText(text)).toBeInTheDocument();
  });

  it("perfil personalizado com tudo em relatórios, mas o servidor diz que o papel da empresa só lê: nenhum botão de escrita", async () => {
    probe(ACCESS_PERSONALIZADO, READ_PERMISSIONS, "owner");
    await screen.findByText("status:ready");
    for (const text of ["criar:false", "visao:false", "compartilhar:false", "editar-meu:false", "arquivar-alheio:false"]) expect(screen.getByText(text)).toBeInTheDocument();
  });

  it("o rótulo do navegador não decide: financeiro com `membership.role` 'viewer' mas com permissão de gravação do servidor grava; o dono com a lista só de leitura não", async () => {
    const financeiro = probe(ACCESS_FINANCEIRO, WRITE_PERMISSIONS, "viewer");
    await screen.findByText("status:ready");
    expect(screen.getByText("criar:true")).toBeInTheDocument();
    expect(screen.getByText("visao:true")).toBeInTheDocument();
    financeiro.unmount();

    probe(ACCESS_DONO, READ_PERMISSIONS, "owner");
    await screen.findByText("status:ready");
    expect(screen.getByText("criar:false")).toBeInTheDocument();
  });

  it("perfil só de ver + papel que grava: salva visão privada (o servidor aceita), mas não cria nem edita", async () => {
    probe(ACCESS_SOMENTE_LEITURA, WRITE_PERMISSIONS, "viewer");
    await screen.findByText("status:ready");
    expect(screen.getByText("visao:true")).toBeInTheDocument();
    expect(screen.getByText("criar:false")).toBeInTheDocument();
    expect(screen.getByText("editar-meu:false")).toBeInTheDocument();
  });

  it("sem resposta do servidor sobre o papel (erro): fecha a escrita, nunca chuta", async () => {
    profile = ACCESS_DONO;
    serveApi(apiMock(http), { "GET /api/reports/definitions": () => { throw apiError(500, "INTERNAL", "falhou"); } });
    renderBuilder(<Probe />);
    await waitFor(() => expect(screen.getByText("status:ready")).toBeInTheDocument());
    expect(screen.getByText("criar:false")).toBeInTheDocument();
    expect(screen.getByText("compartilhar:false")).toBeInTheDocument();
  });

  it("a tela não refaz a regra: dono com `capabilities` false não vê botão nenhum, e quem só vê relatórios segue o que o servidor mandou", async () => {
    const closed = { open: false, edit: false, archive: false, share: false };
    const open = { open: true, edit: true, archive: true, share: true };
    for (const [access, item, list, expected] of [
      [ACCESS_DONO, closed, { create: false, saveView: false }, "false"],
      [ACCESS_SOMENTE_LEITURA, open, { create: true, saveView: true }, "true"],
    ] as const) {
      profile = access;
      http.get.mockResolvedValue({ success: true, data: { items: [{ ...MINE, capabilities: item }, { ...OTHERS, capabilities: item }], capabilities: list } });
      const view = renderBuilder(<Probe />);
      await screen.findByText("status:ready");
      for (const label of ["criar", "visao", "compartilhar", "editar-meu", "arquivar-alheio"]) expect(await screen.findByText(`${label}:${expected}`)).toBeInTheDocument();
      view.unmount();
    }
  });

  it("enquanto o servidor não respondeu, o status é 'loading' (a lista não pisca botões)", () => {
    profile = ACCESS_DONO;
    http.get.mockImplementation(() => new Promise(() => undefined));
    renderBuilder(<Probe />);
    expect(screen.getByText("status:loading")).toBeInTheDocument();
    expect(screen.getByText("criar:false")).toBeInTheDocument();
  });
});
