import { describe, expect, it, vi } from "vitest";

import { BRANCH_PROFILES } from "./branch-profiles";
import { MODULE_REGISTRY, menuEntries } from "./registry";
import {
  NEW_RECORD_IDS,
  NEW_RECORD_TYPES,
  RESERVED_SHORTCUTS,
  availableNewRecordTypes,
  newRecordHref,
  newRecordTypeByKey,
} from "./shortcuts";
import { isAvailable } from "./types";

const OPEN_EVENT = "dz23:new-record-open";

describe("NEW_RECORD_TYPES (F1-G3)", () => {
  it("tem um tipo por id, na ordem de NEW_RECORD_IDS", () => {
    expect(NEW_RECORD_TYPES.map((type) => type.id)).toEqual([...NEW_RECORD_IDS]);
  });

  it("todo atalho é N + uma letra minúscula, sem repetição", () => {
    const seconds = NEW_RECORD_TYPES.map((type) => {
      expect(type.keys[0]).toBe("n");
      expect(type.keys[1]).toMatch(/^[a-z]$/u);
      return type.keys[1];
    });
    expect(new Set(seconds).size).toBe(seconds.length);
  });

  it("segue a tabela do plano", () => {
    const table = Object.fromEntries(NEW_RECORD_TYPES.map((type) => [type.id, type.keys.join(" ")]));
    expect(table).toEqual({
      cliente: "n c", fornecedor: "n f", produto: "n p", servico: "n s", tarefa: "n a", compromisso: "n e",
      oportunidade: "n l", receita: "n r", despesa: "n d", compra: "n m", contrato: "n k", venda: "n v",
      orcamento: "n o", transferencia: "n t", cobranca: "n b", extrato: "n i", nota: "n n",
      // F5-H3: valem a partir da F5.
      pedido_compra: "n g", os: "n w",
    });
  });

  it("nenhum atalho usa combinação reservada do navegador nem Alt / Ctrl+Alt (AltGr no ABNT2)", () => {
    expect(RESERVED_SHORTCUTS).toEqual(["ctrl+t", "ctrl+w", "ctrl+n", "ctrl+l", "alt+d", "alt+f", "alt+e"]);
    for (const type of NEW_RECORD_TYPES) {
      const combo = type.keys.join("+");
      expect(RESERVED_SHORTCUTS).not.toContain(combo);
      expect(combo).not.toMatch(/ctrl|alt|meta|shift/u);
    }
  });

  it("todo tipo disponível (fase atual, F5) abre um formulário existente: tela do registro com ?novo=1", () => {
    const visible = new Map(menuEntries().map((entry) => [entry.id, entry]));
    const available = NEW_RECORD_TYPES.filter((type) => isAvailable(type.availableFrom));
    expect(available.map((type) => type.id)).toEqual([
      "cliente", "fornecedor", "produto", "servico", "tarefa", "compromisso", "oportunidade", "receita", "despesa",
      "compra", "contrato", "venda", "orcamento", "transferencia", "cobranca", "extrato", "nota",
      // F5-J1: com a virada entram o pedido de compra e a OS (sem esconder nenhum dos anteriores).
      "pedido_compra", "os",
    ]);
    // Venda, orçamento e contrato abrem o formulário único de vendas, o extrato vai à aba "A conciliar" e a nota fiscal nasce de uma venda (testes próprios).
    const salesForm = new Set(["venda", "orcamento", "contrato", "extrato", "nota"]);
    for (const type of available) {
      const entry = visible.get(type.moduleId);
      expect(entry, type.id).toBeDefined();
      if (salesForm.has(type.id)) continue;
      const href = newRecordHref(type.id);
      expect(href.startsWith(`${entry!.path}?`), href).toBe(true);
      expect(new URL(href, "http://x").searchParams.get("novo")).toBe("1");
    }
  });

  it("F2-J1: N F abre o cadastro de fornecedor e N L a oportunidade no Funil", () => {
    const fornecedor = NEW_RECORD_TYPES.find((type) => type.id === "fornecedor")!;
    expect(fornecedor).toMatchObject({ moduleId: "fornecedores", access: { resource: "suppliers", action: "create" } });
    expect(newRecordHref("fornecedor")).toBe("/dashboard/fornecedores?novo=1");
    const oportunidade = NEW_RECORD_TYPES.find((type) => type.id === "oportunidade")!;
    expect(oportunidade).toMatchObject({ moduleId: "funil", access: { resource: "sales", action: "create" } });
    expect(newRecordHref("oportunidade")).toBe("/dashboard/funil?novo=1");
  });

  it("F2-J1: N K abre o formulário único no modo contrato (Contratos saiu do menu)", () => {
    const contrato = NEW_RECORD_TYPES.find((type) => type.id === "contrato")!;
    expect(contrato).toMatchObject({ moduleId: "vendas", access: { resource: "contracts", action: "create" } });
    expect(newRecordHref("contrato")).toBe("/dashboard/vendas/novo?novo=contrato");
    expect(newRecordHref("contrato", "/dashboard/vendas")).toBe("/dashboard/vendas/novo?novo=contrato");
  });

  it("F2-J1: o menu Novo lista Novo fornecedor, Nova venda e Novo orçamento (N F, N V, N O) para quem pode criar", () => {
    const listed = availableNewRecordTypes(BRANCH_PROFILES.comercio.newRecordOrder, () => true);
    const byId = new Map(listed.map((type) => [type.id, type]));
    expect(byId.get("fornecedor")).toMatchObject({ label: "Novo fornecedor", keys: ["n", "f"] });
    expect(byId.get("venda")).toMatchObject({ label: "Nova venda", keys: ["n", "v"] });
    expect(byId.get("orcamento")).toMatchObject({ label: "Novo orçamento", keys: ["n", "o"] });

    const semCriar = availableNewRecordTypes(
      BRANCH_PROFILES.comercio.newRecordOrder,
      (resource) => resource !== "suppliers" && resource !== "sales",
    ).map((type) => type.id);
    for (const id of ["fornecedor", "venda", "orcamento", "oportunidade"]) expect(semCriar).not.toContain(id);
  });

  it("variantes do mesmo formulário: serviço, receita e despesa dizem qual abrir", () => {
    expect(newRecordHref("produto")).toBe("/dashboard/produtos?novo=1");
    expect(newRecordHref("servico")).toBe("/dashboard/produtos?novo=1&tipo=servico");
    expect(newRecordHref("receita")).toBe("/dashboard/financeiro?novo=1&tipo=receber");
    expect(newRecordHref("despesa")).toBe("/dashboard/financeiro?novo=1&tipo=pagar");
  });

  it("F2-G5: N V e N O abrem o formulário único de vendas já no tipo certo (de qualquer lugar)", () => {
    expect(newRecordHref("venda")).toBe("/dashboard/vendas/novo?novo=venda");
    expect(newRecordHref("orcamento")).toBe("/dashboard/vendas/novo?novo=orcamento");
    // A paleta passa o caminho do módulo; mesmo assim o destino é o formulário.
    expect(newRecordHref("venda", "/dashboard/vendas")).toBe("/dashboard/vendas/novo?novo=venda");
  });

  it("F3-J1: depois da virada, transferência, cobrança e extrato aparecem (N T, N B, N I); a nota fiscal (N N) entra com a virada da F4 e só para quem pode criar nota", () => {
    for (const id of ["transferencia", "cobranca", "extrato"] as const) {
      const type = NEW_RECORD_TYPES.find((item) => item.id === id)!;
      expect(isAvailable(type.availableFrom), id).toBe(true);
    }
    expect(isAvailable(NEW_RECORD_TYPES.find((item) => item.id === "nota")!.availableFrom)).toBe(true);
    const listed = availableNewRecordTypes(BRANCH_PROFILES.comercio.newRecordOrder, () => true);
    const byId = new Map(listed.map((type) => [type.id, type]));
    expect(byId.get("transferencia")).toMatchObject({ label: "Nova transferência", keys: ["n", "t"] });
    expect(byId.get("cobranca")).toMatchObject({ label: "Nova cobrança", keys: ["n", "b"] });
    expect(byId.get("extrato")).toMatchObject({ label: "Importar extrato", keys: ["n", "i"] });
    expect(byId.get("nota")).toMatchObject({ label: "Nova nota fiscal", keys: ["n", "n"] });
    // Sem a permissão de criar nota fiscal (fiscal.create), o atalho N N não é oferecido.
    const semFiscal = availableNewRecordTypes(BRANCH_PROFILES.comercio.newRecordOrder, (resource, action) => !(resource === "fiscal" && action === "create"));
    expect(semFiscal.map((type) => type.id)).not.toContain("nota");
  });

  it("F4-I7: N N (Nova nota fiscal) só vale na F4, só para quem pode criar nota (fiscal: criar), em todo ramo", () => {
    const nota = NEW_RECORD_TYPES.find((type) => type.id === "nota")!;
    expect(nota).toMatchObject({ label: "Nova nota fiscal", keys: ["n", "n"], availableFrom: "F4", access: { resource: "fiscal", action: "create" } });
    expect(newRecordTypeByKey("n")?.id).toBe("nota");
    for (const profile of Object.values(BRANCH_PROFILES)) {
      const ids = (phase: "F3" | "F4", can: (resource: string, action: string) => boolean) => availableNewRecordTypes(profile.newRecordOrder, can, phase).map((type) => type.id);
      expect(ids("F3", () => true), `${profile.branch} antes da F4`).not.toContain("nota");
      expect(ids("F4", () => true), `${profile.branch} na F4`).toContain("nota");
      expect(ids("F4", (resource, action) => !(resource === "fiscal" && action === "create")), `${profile.branch} sem fiscal.create`).not.toContain("nota");
      // Ver notas não basta: o atalho é de criar.
      expect(ids("F4", (resource, action) => resource === "fiscal" && action === "view"), `${profile.branch} só vê`).not.toContain("nota");
    }
  });

  it("F4-I7: N N leva às vendas, de onde a nota é emitida (não há emissão avulsa: a nota nasce de uma venda, contrato ou PDV)", () => {
    expect(newRecordHref("nota")).toBe("/dashboard/vendas");
    // A paleta passa o caminho do módulo (Notas fiscais); o destino continua o mesmo.
    expect(newRecordHref("nota", "/dashboard/fiscal")).toBe("/dashboard/vendas");
  });
  it("F3-J1: quem não tem a ação não vê os três atalhos novos", () => {
    const sem = availableNewRecordTypes(BRANCH_PROFILES.comercio.newRecordOrder, (resource) => resource !== "bank_accounts" && resource !== "charges" && resource !== "reconciliation").map((type) => type.id);
    for (const id of ["transferencia", "cobranca", "extrato"]) expect(sem).not.toContain(id);
  });

  it("F3-I8: Importar extrato é N I — N E já é Novo compromisso desde a F1, então a letra E não pode ser reaproveitada", () => {
    expect(newRecordTypeByKey("e")?.id).toBe("compromisso");
    expect(newRecordTypeByKey("i")?.id).toBe("extrato");
    expect(newRecordTypeByKey("b")?.id).toBe("cobranca");
    expect(newRecordTypeByKey("t")?.id).toBe("transferencia");
    const extrato = NEW_RECORD_TYPES.find((type) => type.id === "extrato")!;
    expect(extrato).toMatchObject({
      label: "Importar extrato", keys: ["n", "i"], availableFrom: "F3", moduleId: "conciliacao",
      access: { resource: "reconciliation", action: "create" },
    });
    // Nenhuma outra letra é usada duas vezes, mesmo contando os tipos das fases futuras.
    const letters = NEW_RECORD_TYPES.map((type) => type.keys[1]);
    expect(new Set(letters).size).toBe(letters.length);
  });

  it("F3-I8: N I leva à Conciliação na aba 'A conciliar', onde fica o botão Importar extrato", () => {
    expect(newRecordHref("extrato")).toBe("/dashboard/conciliacao?aba=conciliar");
    // A paleta passa o caminho do módulo; o destino continua o mesmo.
    expect(newRecordHref("extrato", "/dashboard/conciliacao")).toBe("/dashboard/conciliacao?aba=conciliar");
  });

  it("F3-I8: da virada em diante o menu Novo lista Nova transferência (N T), Nova cobrança (N B) e Importar extrato (N I) para quem tem a ação", () => {
    const listed = availableNewRecordTypes(BRANCH_PROFILES.comercio.newRecordOrder, () => true, "F3");
    const byId = new Map(listed.map((type) => [type.id, type]));
    expect(byId.get("transferencia")).toMatchObject({ label: "Nova transferência", keys: ["n", "t"] });
    expect(byId.get("cobranca")).toMatchObject({ label: "Nova cobrança", keys: ["n", "b"] });
    expect(byId.get("extrato")).toMatchObject({ label: "Importar extrato", keys: ["n", "i"] });
    expect(byId.has("nota")).toBe(false);

    const semConciliar = availableNewRecordTypes(
      BRANCH_PROFILES.comercio.newRecordOrder,
      (resource, action) => !(resource === "reconciliation" && action === "create"),
      "F3",
    ).map((type) => type.id);
    expect(semConciliar).not.toContain("extrato");
    expect(semConciliar).toContain("cobranca");
  });

  it("F3-I8: todo ramo (inclusive sem ramo) oferece os três atalhos do financeiro, em qualquer ordem", () => {
    for (const profile of Object.values(BRANCH_PROFILES)) {
      const ids = availableNewRecordTypes(profile.newRecordOrder, () => true, "F3").map((type) => type.id);
      for (const id of ["transferencia", "cobranca", "extrato"]) expect(ids, `${profile.branch}: ${id}`).toContain(id);
    }
  });

  it("todo tipo pede a ação create de um recurso que existe", () => {
    for (const type of NEW_RECORD_TYPES) {
      expect(type.access.action).toBe("create");
      expect(MODULE_REGISTRY.some((entry) => entry.id === type.moduleId), type.id).toBe(true);
    }
    expect(NEW_RECORD_TYPES.find((type) => type.id === "produto")!.access.resource).toBe("products");
    expect(NEW_RECORD_TYPES.find((type) => type.id === "despesa")!.access.resource).toBe("finance_payables");
  });

  it("availableNewRecordTypes segue a ordem do ramo e tira o que a pessoa não pode criar", () => {
    const servicos = availableNewRecordTypes(BRANCH_PROFILES.servicos.newRecordOrder, () => true).map((type) => type.id);
    // F5-J1: a Nova OS entra logo depois do compromisso no ramo de serviços.
    expect(servicos.slice(0, 4)).toEqual(["compromisso", "os", "cliente", "servico"]);

    const semProduto = availableNewRecordTypes(
      BRANCH_PROFILES.nao_definido.newRecordOrder,
      (resource, action) => !(resource === "products" && action === "create"),
    ).map((type) => type.id);
    expect(semProduto).not.toContain("produto");
    expect(semProduto).not.toContain("servico");
    expect(semProduto).toContain("cliente");
  });

  it("newRecordTypeByKey acha o tipo pela segunda letra", () => {
    expect(newRecordTypeByKey("c")?.id).toBe("cliente");
    expect(newRecordTypeByKey("C")?.id).toBe("cliente");
    expect(newRecordTypeByKey("z")).toBeUndefined();
  });

  it("open() pede a abertura do formulário pelo evento único", () => {
    const listener = vi.fn();
    document.addEventListener(OPEN_EVENT, listener);
    NEW_RECORD_TYPES.find((type) => type.id === "tarefa")!.open();
    document.removeEventListener(OPEN_EVENT, listener);
    expect(listener).toHaveBeenCalledTimes(1);
    expect((listener.mock.calls[0]![0] as CustomEvent).detail).toEqual({ id: "tarefa" });
  });
});
