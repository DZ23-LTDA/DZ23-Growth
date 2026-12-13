import { describe, expect, it } from "vitest";

import { ALL_TAB_ID, FISCAL_EXTRA_TABS, buildFiscalTabs, type FiscalExtraTab } from "./tabs";
import { makeModels } from "./test-utils";

const everything = () => true;
const ids = (tabs: Array<{ id: string }>) => tabs.map((tab) => tab.id);
/** Abas por ramo, sem as extras da junção (cada tarefa de tela acrescenta a sua): estes testes são só do ramo. */
const build = (models: Parameters<typeof buildFiscalTabs>[0], can: Parameters<typeof buildFiscalTabs>[1], extras: readonly FiscalExtraTab[] = []) => buildFiscalTabs(models, can, extras);

describe("abas de Notas fiscais por ramo (F4-I1, DEC-63)", () => {
  it("comércio: Produto (NF-e) e Consumidor (NFC-e), depois Todas; o resto em Mais tipos", () => {
    const { tabs, more } = build(makeModels("comercio"), everything);
    expect(ids(tabs)).toEqual(["nfe", "nfce", ALL_TAB_ID]);
    expect(tabs.map((tab) => tab.label)).toEqual(["Produto (NF-e)", "Consumidor (NFC-e)", "Todas"]);
    expect(ids(more.map((item) => ({ id: item.model })))).toEqual(
      expect.arrayContaining(["nfse", "nfse_nacional", "cte", "cteos", "cte_simplificado", "mdfe", "dce", "nfcom", "nfgas"]),
    );
  });

  it("serviços: a primeira aba é Serviço (NFS-e), que cobre a NFS-e municipal E a Nacional; produto continua em Mais tipos (nada some)", () => {
    const { tabs, more } = build(makeModels("servicos"), everything);
    expect(tabs[0]).toMatchObject({ id: "nfse", label: "Serviço (NFS-e)", models: ["nfse", "nfse_nacional"] });
    expect(tabs.filter((tab) => tab.label.startsWith("Serviço"))).toHaveLength(1);
    expect(more.map((item) => item.model)).toEqual(expect.arrayContaining(["nfe", "nfce"]));
    expect(more.map((item) => item.model)).not.toContain("nfse_nacional");
  });

  it("indústria usa as notas de produto como o comércio", () => {
    expect(ids(build(makeModels("industria"), everything).tabs)).toEqual(["nfe", "nfce", ALL_TAB_ID]);
  });

  it("transporte de carga destaca CT-e e MDF-e; CT-e Simplificado e DC-e ficam logo no começo de Mais tipos", () => {
    const { tabs, more } = build(makeModels("servicos", "transporte_carga"), everything);
    expect(ids(tabs)).toEqual(["cte", "mdfe", ALL_TAB_ID]);
    expect(more.slice(0, 2).map((item) => item.model)).toEqual(["cte_simplificado", "dce"]);
    expect(more.map((item) => item.model)).toEqual(expect.arrayContaining(["nfe", "nfce", "nfse"]));
  });

  it("telecom destaca NFCom", () => {
    expect(ids(build(makeModels("servicos", "telecom"), everything).tabs)).toEqual(["nfcom", ALL_TAB_ID]);
  });

  it("sem ramo definido (ou sem a resposta do servidor): o conjunto comum, nunca um menor", () => {
    const fallback = build(null, everything);
    expect(ids(fallback.tabs)).toEqual(["nfe", "nfce", "nfse", ALL_TAB_ID]);
    expect(fallback.tabs[2]).toMatchObject({ models: ["nfse", "nfse_nacional"] });
    expect(fallback.more.length).toBeGreaterThan(0);
  });

  it("modelo sem motor (NF3e, NFAg, BP-e, GTV-e) nunca aparece como aba nem em Mais tipos", () => {
    const { tabs, more } = build(makeModels("misto"), everything);
    const shown = [...ids(tabs), ...more.map((item) => item.model)];
    for (const model of ["nf3e", "nfag", "bpe", "gtve"]) expect(shown).not.toContain(model);
  });

  it("toda aba tem um modelo só uma vez entre abas e Mais tipos", () => {
    const { tabs, more } = build(makeModels("comercio"), everything);
    const all = [...ids(tabs).filter((id) => id !== ALL_TAB_ID), ...more.map((item) => item.model)];
    expect(new Set(all).size).toBe(all.length);
  });

  it("abas extras (Recebidas, Reforma) só entram para quem tem o acesso delas", () => {
    const extra: FiscalExtraTab = { id: "recebidas", label: "Recebidas", access: { resource: "fiscal_received", action: "view" }, render: () => null };
    const allowed = build(makeModels("comercio"), (resource) => resource === "fiscal" || resource === "fiscal_received", [extra]);
    expect(ids(allowed.tabs)).toEqual(["nfe", "nfce", ALL_TAB_ID, "recebidas"]);
    const denied = build(makeModels("comercio"), (resource) => resource === "fiscal", [extra]);
    expect(ids(denied.tabs)).toEqual(["nfe", "nfce", ALL_TAB_ID]);
  });

  it("F4-J2: sem ver as notas emitidas (o comprador), só as abas extras que a pessoa pode ver — nada de lista de emitidas nem Mais tipos", () => {
    const buyer = buildFiscalTabs(makeModels("comercio"), (resource) => resource === "fiscal_received");
    expect(ids(buyer.tabs)).toEqual(["recebidas"]);
    expect(buyer.more).toEqual([]);
    expect(buildFiscalTabs(makeModels("comercio"), () => false)).toEqual({ tabs: [], more: [] });
  });

  it("a junção traz a aba Recebidas (F4-I4), só para quem vê as notas recebidas; o atendente não vê", () => {
    const received = FISCAL_EXTRA_TABS.find((tab) => tab.id === "recebidas");
    expect(received).toMatchObject({ label: "Recebidas", access: { resource: "fiscal_received", action: "view" } });
    expect(ids(buildFiscalTabs(makeModels("comercio"), everything).tabs)).toContain("recebidas");
    expect(ids(buildFiscalTabs(makeModels("comercio"), (resource) => resource !== "fiscal_received").tabs)).not.toContain("recebidas");
    // Recebidas vem antes de Reforma Tributária (a ordem das tarefas de tela).
    const order = ids(buildFiscalTabs(makeModels("comercio"), everything).tabs);
    expect(order.indexOf("recebidas")).toBeLessThan(order.indexOf("reforma"));
  });

  it("a junção traz a aba Reforma Tributária (F4-I6), só para quem vê as notas fiscais", () => {
    const reforma = FISCAL_EXTRA_TABS.find((tab) => tab.id === "reforma");
    expect(reforma).toMatchObject({ label: "Reforma Tributária", access: { resource: "fiscal", action: "view" } });
    expect(ids(buildFiscalTabs(makeModels("comercio"), everything).tabs)).toContain("reforma");
    expect(ids(buildFiscalTabs(makeModels("comercio"), (resource) => resource !== "fiscal").tabs)).not.toContain("reforma");
  });
});