import { describe, expect, it } from "vitest";

import { accessDecision } from "../../e2e/helpers/access-denials";

/**
 * F1-FIX12 item 5: a API simulada do e2e responde como o servidor para cada perfil pronto. O FIX9
 * só negava `/api/<recurso>` de um nível e negava prefixos inteiros que o servidor não nega.
 */
describe("e2e: negações simuladas iguais às do servidor (F1-FIX12 item 5)", () => {
  it("nega o detalhe `/api/<recurso>/<id>` de recurso que o perfil não vê", () => {
    // F3-C5/C6: o financeiro antigo saiu do mapa de recursos do servidor (responde 410 para todos os perfis, o front
    // nem chama mais); a negação por perfil das rotas novas é do servidor (`/api/finance/titles` etc.).
    expect(accessDecision("atendente", "/api/finance/abc")).toBeNull();
    expect(accessDecision("vendedor", "/api/finance")).toBeNull();
    expect(accessDecision("contador", "/api/contacts/abc")).toBeNull();
    expect(accessDecision("contador", "/api/tasks/abc")).toEqual({ kind: "deny" });
  });

  it("lista de módulos é de todo membro; o detalhe do módulo exige configurações", () => {
    expect(accessDecision("vendedor", "/api/modules")).toBeNull();
    expect(accessDecision("vendedor", "/api/modules/m1")).toEqual({ kind: "deny" });
  });

  it("não nega o que o servidor permite: empresas, usuários e o estado do WhatsApp", () => {
    for (const path of ["/api/companies", "/api/users", "/api/companies/c1/settings", "/api/whatsapp/status", "/api/whatsapp/channel-preference"]) {
      expect(accessDecision("contador", path), path).toBeNull();
    }
  });

  // F1-FIX13: o servidor passou a negar atendimento, movimentos de estoque, caixa do PDV, documentos
  // e notas fiscais para quem não tem `view` no recurso; a simulação nega igual.
  // F5-A1: contador e vendedor passaram a ver estoque e caixa (o vendedor, o caixa "só os seus"); quem não vê estoque nem
  // caixa é o atendente.
  it("nega atendimento, estoque, caixa, documentos e notas como o servidor (F1-FIX13)", () => {
    for (const path of ["/api/inbox/conversations", "/api/inbox/quality", "/api/inbox/queues", "/api/inbox/queues/q1/holidays", "/api/storage/documents"]) {
      expect(accessDecision("contador", path), path).toEqual({ kind: "deny" });
    }
    for (const path of ["/api/inventory/movements", "/api/pos/register/current", "/api/pos/integration-outbox/status"]) {
      expect(accessDecision("atendente", path), path).toEqual({ kind: "deny" });
      expect(accessDecision("contador", path), `contador ${path}`).toBeNull();
    }
    for (const path of ["/api/fiscal/documents/d1"]) {
      expect(accessDecision("vendedor", path), path).toEqual({ kind: "deny" });
    }
    expect(accessDecision("vendedor", "/api/inventory/movements")).toBeNull();
    expect(accessDecision("vendedor", "/api/pos/register/current")).toBeNull();
    expect(accessDecision("financeiro", "/api/inbox/conversations")).toEqual({ kind: "deny" });
    // F4-A1: vendedor tem `fiscal` view com "só os seus": prontidão passa, lista vem vazia.
    expect(accessDecision("vendedor", "/api/fiscal/readiness")).toBeNull();
    expect(accessDecision("vendedor", "/api/fiscal/documents")).toEqual({ kind: "empty" });
  });

  it("deixa passar quem tem `view` no recurso (F1-FIX13)", () => {
    expect(accessDecision("vendedor", "/api/inbox/conversations")).toBeNull();
    expect(accessDecision("vendedor", "/api/inbox/queues")).toBeNull();
    expect(accessDecision("contador", "/api/fiscal/documents")).toBeNull();
    expect(accessDecision("financeiro", "/api/storage/documents")).toBeNull();
    expect(accessDecision("financeiro", "/api/fiscal/readiness")).toBeNull();
    expect(accessDecision("dono", "/api/inventory/movements")).toBeNull();
  });

  // F4-J3: as notas RECEBIDAS (`/api/fiscal/v2/received…`) são do recurso `fiscal_received` no servidor
  // (route-inventory/f4-notas-recebidas.ts, f4-sino-fiscal.ts), não de `fiscal`: o comprador (só `fiscal_received`) lê,
  // o vendedor (só `fiscal` dele) é negado; a configuração da captura é `fiscal_setup`; os alvos de "Buscar agora"
  // exigem editar as recebidas (o "somente leitura" vê a lista, mas não os alvos).
  it("notas recebidas seguem `fiscal_received`, como o servidor (F4-J3)", () => {
    for (const path of ["/api/fiscal/v2/received", "/api/fiscal/v2/received/alerts", "/api/fiscal/v2/received/capture-targets", "/api/fiscal/v2/received/r1", "/api/fiscal/v2/received/suppliers"]) {
      expect(accessDecision("comprador", path), `comprador ${path}`).toBeNull();
      expect(accessDecision("vendedor", path), `vendedor ${path}`).toEqual({ kind: "deny" });
    }
    expect(accessDecision("comprador", "/api/fiscal/v2/received/settings/e1")).toEqual({ kind: "deny" });
    expect(accessDecision("contador", "/api/fiscal/v2/received/settings/e1")).toBeNull();
    expect(accessDecision("comprador", "/api/fiscal/documents")).toEqual({ kind: "deny" });
    expect(accessDecision("somente_leitura", "/api/fiscal/v2/received")).toBeNull();
    expect(accessDecision("somente_leitura", "/api/fiscal/v2/received/capture-targets")).toEqual({ kind: "deny" });
  });

  // F5-A1: quem vê o caixa só "os seus" (vendedor) recebe a lista vazia; o contador passou a ver o caixa inteiro.
  it("onde o servidor esvazia a lista, a simulação devolve vazio (não 403)", () => {
    expect(accessDecision("vendedor", "/api/pos/sales")).toEqual({ kind: "empty" });
    expect(accessDecision("vendedor", "/api/pos/cash-movements")).toEqual({ kind: "empty" });
    expect(accessDecision("contador", "/api/pos/sales")).toBeNull();
    expect(accessDecision("contador", "/api/pos/cash-movements")).toBeNull();
    expect(accessDecision("vendedor", "/api/developer/api-keys")).toEqual({ kind: "empty" });
  });

  it("perfis de acesso exigem users.edit; o dono vê tudo", () => {
    expect(accessDecision("vendedor", "/api/access/profiles")).toEqual({ kind: "deny" });
    expect(accessDecision("dono", "/api/finance/abc")).toBeNull();
    expect(accessDecision("dono", "/api/access/profiles")).toBeNull();
  });

  // F1-FIX14: o servidor passou a negar automações sem `settings.view`, a leitura dos agentes e das
  // ferramentas da Sofia sem `sofia.view` e a agenda do Google sem `calendar.view`; a simulação nega
  // igual. A inteligência operacional não nega (filtra item a item): passa para a simulação base.
  it("nega automações, agentes e agenda do Google como o servidor (F1-FIX14)", () => {
    for (const persona of ["vendedor", "financeiro", "contador"] as const) {
      for (const path of ["/api/automation/rules", "/api/automation/templates", "/api/automation/runs"]) {
        expect(accessDecision(persona, path), `${persona} ${path}`).toEqual({ kind: "deny" });
      }
      for (const path of ["/api/agent-tools/registry", "/api/agents/a1/tools", "/api/agent-tool-operations", "/api/agent-tool-limits"]) {
        expect(accessDecision(persona, path), `${persona} ${path}`).toEqual({ kind: "deny" });
      }
    }
    expect(accessDecision("contador", "/api/integrations/google/calendar/events")).toEqual({ kind: "deny" });
    expect(accessDecision("vendedor", "/api/integrations/google/calendar/events")).toBeNull();
  });

  it("Relatórios: nega quem não vê o recurso e deixa passar quem vê, inclusive o Financeiro com centro de custo (F6-J1)", () => {
    for (const path of ["/api/reports/library", "/api/reports/library/vendas", "/api/reports/exports", "/api/reports/schedules"]) {
      for (const persona of ["vendedor", "operador_caixa", "tecnico", "estoquista"] as const) expect(accessDecision(persona, path), `${persona} ${path}`).toEqual({ kind: "deny" });
      for (const persona of ["financeiro", "financeiro_centro_custo", "contador", "somente_leitura"] as const) expect(accessDecision(persona, path), `${persona} ${path}`).toBeNull();
    }
  });

  it("deixa passar quem tem a ação e não nega o que o servidor filtra (F1-FIX14)", () => {
    expect(accessDecision("dono", "/api/automation/rules")).toBeNull();
    for (const path of ["/api/operational-intelligence/timeline", "/api/operational-intelligence/next-best-actions"]) {
      expect(accessDecision("vendedor", path), path).toBeNull();
      expect(accessDecision("contador", path), path).toBeNull();
    }
  });
});
