import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/*
 * F6-L1 — nenhuma função da antiga `ReportsPage` se perde. A lista abaixo foi tirada de `git show 7a00b7f42:src/pages/ReportsPage.tsx`
 * (não da memória): cada cartão, indicador, coluna, exportação e opção de período que a tela tinha. Cada item aponta para o DESTINO
 * REAL no app de hoje (arquivo + trecho que existe no código).
 *
 * R-F6-33 (FIX-L1): a regra da dona é NUNCA remover função. As 17 que a L1 achou sem destino voltaram (`RECUPERADAS`), cada uma com o
 * lugar na tela e o relatório do servidor. DEFEITOS_SEM_DESTINO_REAL tem de continuar VAZIA: função que perder o destino se conserta,
 * não se anota aqui.
 */
const ROOT = join(__dirname, "..", "..", "..");
const ANTIGA = "7a00b7f42";

type Grupo = "cartao" | "indicador" | "coluna" | "exportacao" | "periodo";
interface Destino { arquivo: string; marcador: string }
interface Funcao { cartao: string; grupo: Grupo; antigo: string; destinos: Destino[]; nota?: string }

const d = (arquivo: string, marcador: string): Destino => ({ arquivo, marcador });
const RESUMO = "src/features/reports/OperationalSummary.tsx";
const BIBLIOTECA = "src/features/reports/ReportLibrary.tsx";
const FORMATOS = "src/features/reports/api.ts";
const REGISTRO = "src/app/modules/registry.ts";
const TITULOS = "src/features/finance/TitlesList.tsx";
const FUNIL = "src/features/crm/FunnelBoard.tsx";
const TAREFAS = "src/pages/TasksPage.tsx";
const TAREFAS_AJUDA = "src/pages/tasks-page.helpers.ts";
const CATALOGO = "src/features/catalog/CatalogList.tsx";
const CAIXA = "src/features/pos/PosSalesReportPanel.tsx";
const CAIXA_CSV = "backend/api/src/pos/reports/pos-sales-report.service.ts";
const CONVERSAS = "src/components/inbox/ConversationList.tsx";
const CONVERSA = "src/components/inbox/ConversationPanel.tsx";
const INBOX = "src/pages/InboxPage.tsx";
const MOV_RELATORIO = "backend/api/src/reports/library/stock-movements.report.ts";
const MOV_METRICAS = "backend/api/src/reports/catalog/metrics/movimentacoes-estoque.metrics.ts";
const PERIODOS = "src/features/reports/PeriodPicker.tsx";
const ACOES = "src/features/reports/SummaryActions.tsx";
const LISTAS = "backend/api/src/reports/library/operational-lists.report.ts";
const CONSOLIDADO = "backend/api/src/reports/library/operational-summary.report.ts";
const RESUMO_SERVIDOR = "backend/api/src/reports/indicators/operational-summary.service.ts";
const RESUMO_ROTA = "backend/api/src/plugins/reports-operational-summary.ts";

const PDF = d(FORMATOS, '{ format: "pdf", label: "Exportar PDF" }');
const CSV_SERVIDOR = d(FORMATOS, '{ format: "csv"');

/** Cartões da tela antiga (títulos literais de `ReportCard`/`CardTitle`). */
const CARTOES: Funcao[] = [
  { cartao: "Visão consolidada", grupo: "cartao", antigo: "Visão consolidada", destinos: [d(RESUMO, "Resumo da empresa")] },
  { cartao: "Financeiro", grupo: "cartao", antigo: "Financeiro", destinos: [d(RESUMO, '"Financeiro"'), d(REGISTRO, 'path: "/dashboard/financeiro"')] },
  { cartao: "CRM", grupo: "cartao", antigo: "CRM", destinos: [d(RESUMO, '"Funil de vendas"'), d(REGISTRO, 'path: "/dashboard/funil"')] },
  { cartao: "Tarefas", grupo: "cartao", antigo: "Tarefas", destinos: [d(RESUMO, '"Tarefas"'), d(REGISTRO, 'path: "/dashboard/tarefas"')] },
  { cartao: "Produtos e serviços", grupo: "cartao", antigo: "Produtos e serviços", destinos: [d(RESUMO, '"Produtos e serviços"'), d(REGISTRO, 'path: "/dashboard/produtos"')] },
  { cartao: "Movimentações de estoque", grupo: "cartao", antigo: "Movimentações de estoque", destinos: [d(BIBLIOTECA, "movimentacoes_estoque"), d("backend/api/src/reports/library/index.ts", "stockMovementsReport,")], nota: "R-F6-22 (C7): relatório do servidor na biblioteca" },
  { cartao: "PDV / Vendas", grupo: "cartao", antigo: "PDV / Vendas", destinos: [d(BIBLIOTECA, 'CASH_REPORT_PATH = "/dashboard/caixa?aba=avancado"'), d(CAIXA, "Vendas válidas")] },
  { cartao: "Atendimentos (Inbox)", grupo: "cartao", antigo: "Atendimentos (Inbox)", destinos: [d(RESUMO, '"Atendimentos"'), d(REGISTRO, 'path: "/dashboard/mensagens"')] },
];

/** Indicadores (rótulos dos quadradinhos) e para onde foram. Rótulo trocado de propósito: nota. */
const INDICADORES: Funcao[] = [
  { cartao: "Visão consolidada", grupo: "indicador", antigo: "Receita (pago)", destinos: [d(RESUMO, '"Recebido no período"')], nota: "renomeado: é dinheiro recebido, não receita (R-F6-16)" },
  { cartao: "Visão consolidada", grupo: "indicador", antigo: "A receber", destinos: [d(RESUMO, '"Contas a receber em aberto"')] },
  { cartao: "Visão consolidada", grupo: "indicador", antigo: "Vencido", destinos: [d(RESUMO, '"Contas a receber vencidas"')] },
  { cartao: "Visão consolidada", grupo: "indicador", antigo: "Oportunidades", destinos: [d(RESUMO, '"Oportunidades abertas"')], nota: "agora só as abertas (R-F6-16)" },
  { cartao: "Visão consolidada", grupo: "indicador", antigo: "Conversão", destinos: [d(RESUMO, '"Conversão do funil no período"')], nota: "ganhas ÷ (ganhas + perdidas), no servidor (I1)" },
  { cartao: "Visão consolidada", grupo: "indicador", antigo: "Produtos e serviços", destinos: [d(RESUMO, '"Itens ativos (produtos, serviços e kits)"')] },
  { cartao: "Visão consolidada", grupo: "indicador", antigo: "Tarefas atrasadas", destinos: [d(RESUMO, '"Tarefas atrasadas"')] },
  { cartao: "Visão consolidada", grupo: "indicador", antigo: "Atend. pendentes", destinos: [d(RESUMO, '"Atendimentos pendentes"')] },
  { cartao: "Financeiro", grupo: "indicador", antigo: "Recebido", destinos: [d(RESUMO, '"Recebido no período"')] },
  { cartao: "Financeiro", grupo: "indicador", antigo: "Em aberto", destinos: [d(RESUMO, '"Contas a receber em aberto"')] },
  { cartao: "Financeiro", grupo: "indicador", antigo: "Vencido", destinos: [d(RESUMO, '"Contas a receber vencidas"')] },
  { cartao: "CRM", grupo: "indicador", antigo: "Clientes", destinos: [d(RESUMO, '"Clientes cadastrados"')] },
  { cartao: "CRM", grupo: "indicador", antigo: "Oportunidades", destinos: [d(RESUMO, '"Oportunidades abertas"')] },
  { cartao: "CRM", grupo: "indicador", antigo: "Ganhas", destinos: [d(RESUMO, '"Oportunidades ganhas no período"')] },
  { cartao: "CRM", grupo: "indicador", antigo: "Valor total", destinos: [d(RESUMO, '"Valor do funil aberto"')], nota: "agora só o funil aberto (R-F6-16)" },
  { cartao: "Tarefas", grupo: "indicador", antigo: "Atrasadas", destinos: [d(RESUMO, '"Tarefas atrasadas"')] },
  { cartao: "Produtos e serviços", grupo: "indicador", antigo: "Itens", destinos: [d(CATALOGO, "data.total")] },
  { cartao: "Produtos e serviços", grupo: "indicador", antigo: "Ativos", destinos: [d(RESUMO, '"Itens ativos (produtos, serviços e kits)"')] },
  { cartao: "Produtos e serviços", grupo: "indicador", antigo: "Produtos", destinos: [d(CATALOGO, "TYPE_NAMES[itemType]")] },
  { cartao: "Produtos e serviços", grupo: "indicador", antigo: "Serviços", destinos: [d(CATALOGO, "TYPE_NAMES[itemType]")] },
  { cartao: "Movimentações de estoque", grupo: "indicador", antigo: "Entradas", destinos: [d(MOV_METRICAS, "movimentacoes_estoque_entradas")] },
  { cartao: "Movimentações de estoque", grupo: "indicador", antigo: "Saídas", destinos: [d(MOV_METRICAS, "movimentacoes_estoque_saidas")] },
  { cartao: "Movimentações de estoque", grupo: "indicador", antigo: "Ajustes", destinos: [d(MOV_METRICAS, "movimentacoes_estoque_ajustes")] },
  { cartao: "Movimentações de estoque", grupo: "indicador", antigo: "Total mov.", destinos: [d(MOV_METRICAS, "movimentacoes_estoque_total")] },
  { cartao: "PDV / Vendas", grupo: "indicador", antigo: "Vendas", destinos: [d(CAIXA, "Vendas válidas")] },
  { cartao: "PDV / Vendas", grupo: "indicador", antigo: "Receita", destinos: [d(CAIXA, "formatCents(totals.totalCents)")], nota: "mostrado como total das vendas válidas" },
  { cartao: "PDV / Vendas", grupo: "indicador", antigo: "Ticket médio", destinos: [d(CAIXA, "Ticket médio")] },
  { cartao: "PDV / Vendas", grupo: "indicador", antigo: "Canceladas", destinos: [d(CAIXA, "Cancelamentos")] },
  { cartao: "Atendimentos (Inbox)", grupo: "indicador", antigo: "Total", destinos: [d(INBOX, "quality.volume")] },
  { cartao: "Atendimentos (Inbox)", grupo: "indicador", antigo: "Pendentes", destinos: [d(RESUMO, '"Atendimentos pendentes"')] },
  { cartao: "Atendimentos (Inbox)", grupo: "indicador", antigo: "SLA estourado", destinos: [d(INBOX, "{quality.slaBreaches}</strong> respostas fora do prazo")] },
  { cartao: "Atendimentos (Inbox)", grupo: "indicador", antigo: "Resolvidas", destinos: [d(INBOX, "resolvidas de")] },
];

/** Colunas das tabelas (as chaves das linhas de cada cartão). */
const COLUNAS: Funcao[] = [
  ...["Cliente", "Descrição", "Status", "Vencimento"].map((antigo) => ({ cartao: "Financeiro", grupo: "coluna" as const, antigo, destinos: [d(TITULOS, antigo === "Status" ? "Situação" : antigo === "Cliente" ? "item.partyName" : antigo)] })),
  { cartao: "Financeiro", grupo: "coluna", antigo: "Valor", destinos: [d(TITULOS, "Valor")] },
  { cartao: "CRM", grupo: "coluna", antigo: "Oportunidade", destinos: [d(FUNIL, "opportunity")] },
  { cartao: "CRM", grupo: "coluna", antigo: "Contato", destinos: [d(FUNIL, "opportunity.contactName")] },
  { cartao: "CRM", grupo: "coluna", antigo: "Valor", destinos: [d(FUNIL, "formatMoneyCents(opportunity.valueCents)")] },
  { cartao: "CRM", grupo: "coluna", antigo: "Etapa", destinos: [d(FUNIL, "groupByStage")] },
  { cartao: "Tarefas", grupo: "coluna", antigo: "Título", destinos: [d(TAREFAS, "{t.title}")] },
  { cartao: "Tarefas", grupo: "coluna", antigo: "Responsável", destinos: [d(TAREFAS_AJUDA, "Sem responsavel")] },
  { cartao: "Tarefas", grupo: "coluna", antigo: "Prioridade", destinos: [d(TAREFAS, "meta.priorityLabel")] },
  { cartao: "Tarefas", grupo: "coluna", antigo: "Status", destinos: [d(TAREFAS, "meta.statusLabel")] },
  { cartao: "Tarefas", grupo: "coluna", antigo: "Prazo", destinos: [d(TAREFAS_AJUDA, "Sem prazo")] },
  { cartao: "Produtos e serviços", grupo: "coluna", antigo: "SKU", destinos: [d(CATALOGO, "SKU: row.sku")] },
  { cartao: "Produtos e serviços", grupo: "coluna", antigo: "Nome", destinos: [d(CATALOGO, "Nome: row.name")] },
  { cartao: "Produtos e serviços", grupo: "coluna", antigo: "Unidade", destinos: [d(CATALOGO, "Unidade: row.unit")] },
  { cartao: "Produtos e serviços", grupo: "coluna", antigo: "Preço", destinos: [d(CATALOGO, '"Preço de venda"')] },
  { cartao: "Produtos e serviços", grupo: "coluna", antigo: "Ativo", destinos: [d(CATALOGO, "Situação: row.active")] },
  { cartao: "Movimentações de estoque", grupo: "coluna", antigo: "Produto", destinos: [d(MOV_RELATORIO, "key: 'produto'")] },
  { cartao: "Movimentações de estoque", grupo: "coluna", antigo: "Tipo", destinos: [d(MOV_RELATORIO, "key: 'tipo'")] },
  { cartao: "Movimentações de estoque", grupo: "coluna", antigo: "Qtd", destinos: [d(MOV_RELATORIO, "key: 'quantidade'")] },
  { cartao: "Movimentações de estoque", grupo: "coluna", antigo: "Motivo", destinos: [d(MOV_RELATORIO, "key: 'motivo'")] },
  { cartao: "Movimentações de estoque", grupo: "coluna", antigo: "Data", destinos: [d(MOV_RELATORIO, "key: 'data'")] },
  { cartao: "PDV / Vendas", grupo: "coluna", antigo: "Data", destinos: [d(CAIXA_CSV, "'Data;Venda;")] },
  { cartao: "PDV / Vendas", grupo: "coluna", antigo: "Total", destinos: [d(CAIXA_CSV, "Total (R$)")] },
  { cartao: "PDV / Vendas", grupo: "coluna", antigo: "Vendedor", destinos: [d(CAIXA_CSV, "Vendedor;")] },
  { cartao: "Atendimentos (Inbox)", grupo: "coluna", antigo: "Cliente", destinos: [d(CONVERSAS, "t.customer")] },
  { cartao: "Atendimentos (Inbox)", grupo: "coluna", antigo: "Canal", destinos: [d(CONVERSAS, "t.channel")] },
  { cartao: "Atendimentos (Inbox)", grupo: "coluna", antigo: "Prioridade", destinos: [d(CONVERSA, "Prioridade: {thread.priority}")] },
  { cartao: "Atendimentos (Inbox)", grupo: "coluna", antigo: "Status", destinos: [d(CONVERSAS, "t.status")] },
  { cartao: "Atendimentos (Inbox)", grupo: "coluna", antigo: "Responsável", destinos: [d(CONVERSA, "Responsável: {person(thread.assignee)}")] },
];

/** Exportações e impressão. CSV de produtos e de vendas do caixa existem nas telas de origem; os da biblioteca vêm do servidor. */
const EXPORTACOES: Funcao[] = [
  { cartao: "Produtos e serviços", grupo: "exportacao", antigo: "CSV (produtos.csv)", destinos: [d(CATALOGO, "Exportar CSV")] },
  { cartao: "Movimentações de estoque", grupo: "exportacao", antigo: "CSV (estoque-movimentacoes.csv)", destinos: [CSV_SERVIDOR], nota: "exportação do servidor da biblioteca (D2)" },
  { cartao: "PDV / Vendas", grupo: "exportacao", antigo: "CSV (pdv.csv)", destinos: [d(CAIXA, "Exportar CSV")] },
  { cartao: "Movimentações de estoque", grupo: "exportacao", antigo: "Imprimir", destinos: [PDF], nota: "substituído por PDF do servidor (E2); não há mais window.print" },
  { cartao: "PDV / Vendas", grupo: "exportacao", antigo: "Imprimir", destinos: [PDF], nota: "substituído por PDF do servidor na biblioteca de vendas (E2)" },
  { cartao: "Visão consolidada", grupo: "periodo", antigo: "Últimos 7 dias", destinos: [d(PERIODOS, '"Últimos 7 dias"')] },
  { cartao: "Visão consolidada", grupo: "periodo", antigo: "Últimos 30 dias", destinos: [d(PERIODOS, '"Últimos 30 dias"')] },
  { cartao: "Visão consolidada", grupo: "periodo", antigo: "Último ano", destinos: [d(PERIODOS, '["ultimo_ano", "Último ano (365 dias)"]'), d(RESUMO_ROTA, "['ultimo_ano', 364]")], nota: "FIX-L1: de novo 365 dias corridos; Ano atual e Ano anterior continuam ao lado" },
  { cartao: "Visão consolidada", grupo: "periodo", antigo: "Seção Vendas do servidor (F2-G8)", destinos: [d(RESUMO, "SalesReportSection")] },
];

/** CSV e Imprimir do cartão: o botão na área da tela, a ligação da área com o relatório e o relatório do servidor. */
const arquivoDoCartao = (cartao: string, area: string, relatorio: string, antigo: string): Funcao => ({
  cartao, grupo: "exportacao", antigo,
  destinos: [
    d(RESUMO, "actions={reportKey ? <SummaryActions list"), d(ACOES, `${area}: "${relatorio}"`), d(LISTAS, `key: '${relatorio}'`),
    d(ACOES, antigo === "Imprimir" ? "aria-label={`Imprimir ${name}`}" : "aria-label={`CSV ${full}`}"),
  ],
});

/** As 17 funções que a L1 achou sem destino (evidencias/F06/L1/README.md) e que voltaram na FIX-L1. */
const RECUPERADAS: Funcao[] = [
  { cartao: "Visão consolidada", grupo: "exportacao", antigo: "CSV (kpis-consolidados.csv)", destinos: [d(RESUMO, "reportKey={SUMMARY_REPORT}"), d(ACOES, 'SUMMARY_REPORT = "resumo_operacional"'), d(CONSOLIDADO, "label: 'Indicador'"), d(CONSOLIDADO, "label: 'Valor'")] },
  { cartao: "Financeiro", grupo: "indicador", antigo: "Faturas", destinos: [d(RESUMO, '"Faturas no período"'), d(RESUMO_SERVIDOR, "operacional_faturas_periodo")] },
  arquivoDoCartao("Financeiro", "financeiro", "contas_do_periodo", "CSV (financeiro.csv)"),
  arquivoDoCartao("Financeiro", "financeiro", "contas_do_periodo", "Imprimir"),
  arquivoDoCartao("CRM", "crm", "oportunidades", "CSV (crm.csv)"),
  arquivoDoCartao("CRM", "crm", "oportunidades", "Imprimir"),
  { cartao: "Tarefas", grupo: "indicador", antigo: "Total", destinos: [d(RESUMO, '"Total de tarefas"'), d(RESUMO_SERVIDOR, "operacional_tarefas_total")] },
  { cartao: "Tarefas", grupo: "indicador", antigo: "Concluídas", destinos: [d(RESUMO, '"Tarefas concluídas"'), d(RESUMO_SERVIDOR, "operacional_tarefas_concluidas")] },
  { cartao: "Tarefas", grupo: "indicador", antigo: "Alta prioridade", destinos: [d(RESUMO, '"Tarefas de alta prioridade"'), d(RESUMO_SERVIDOR, "operacional_tarefas_alta_prioridade")] },
  arquivoDoCartao("Tarefas", "tarefas", "tarefas", "CSV (tarefas.csv)"),
  arquivoDoCartao("Tarefas", "tarefas", "tarefas", "Imprimir"),
  arquivoDoCartao("Produtos e serviços", "produtos", "catalogo_itens", "Imprimir"),
  { cartao: "PDV / Vendas", grupo: "coluna", antigo: "Itens", destinos: [d(CAIXA, 'head={["Data", "Itens", "Total", "Vendedor"]}'), d(LISTAS, "column('itens', 'Itens', 'inteiro')")] },
  arquivoDoCartao("Atendimentos (Inbox)", "conversas", "atendimentos", "CSV (atendimentos.csv)"),
  arquivoDoCartao("Atendimentos (Inbox)", "conversas", "atendimentos", "Imprimir"),
  { cartao: "Visão consolidada", grupo: "periodo", antigo: "Últimos 90 dias", destinos: [d(PERIODOS, '["ultimos_90_dias", "Últimos 90 dias"]'), d(RESUMO_ROTA, "['ultimos_90_dias', 89]")] },
  { cartao: "Visão consolidada", grupo: "periodo", antigo: "Todo o período", destinos: [d(PERIODOS, '["todo_o_periodo", "Todo o período"]'), d(RESUMO_ROTA, "const ALL_TIME = 'todo_o_periodo'")] },
];

/** O que a L1 não listou e estava só em outra tela (ou em lugar nenhum): voltou para o cartão onde a pessoa procurava. */
const DE_VOLTA_AO_CARTAO: Funcao[] = [
  ...([["Itens", '"Itens no catálogo"'], ["Produtos", '"Produtos no catálogo"'], ["Serviços", '"Serviços no catálogo"']] as const)
    .map(([antigo, marcador]): Funcao => ({ cartao: "Produtos e serviços", grupo: "indicador", antigo, destinos: [d(RESUMO, marcador)] })),
  ...([["Total", '"Total de atendimentos"'], ["SLA estourado", '"Atendimentos com SLA estourado"'], ["Resolvidas", '"Atendimentos resolvidos"']] as const)
    .map(([antigo, marcador]): Funcao => ({ cartao: "Atendimentos (Inbox)", grupo: "indicador", antigo, destinos: [d(RESUMO, marcador)] })),
  { cartao: "PDV / Vendas", grupo: "exportacao", antigo: "CSV (pdv.csv)", destinos: [d(ACOES, 'caixa: "vendas_do_caixa"')] },
  // A tabela de 8 linhas de cada cartão ("Mostrando 8 de N registros"): agora é a lista inteira, a um clique.
  { cartao: "Todos os cartões", grupo: "coluna", antigo: "Mostrando 8 de", destinos: [d(ACOES, "Ver a lista"), d(CAIXA, "Mostrando {INT.format(rows.length)} de")] },
];

const PRESERVADAS: Funcao[] = [...CARTOES, ...INDICADORES, ...COLUNAS, ...EXPORTACOES, ...RECUPERADAS, ...DE_VOLTA_AO_CARTAO];

/** Funções antigas sem destino real. VAZIA desde a FIX-L1 (R-F6-33) e assim tem de ficar; ver o cabeçalho. */
const DEFEITOS_SEM_DESTINO_REAL: readonly Funcao[] = [];
const texto = (arquivo: string): string => readFileSync(join(ROOT, arquivo), "utf8");

/** Texto da tela antiga no commit fixado, ou `null` se este retrato não tem o histórico. */
function telaAntiga(): string | null {
  try {
    return execFileSync("git", ["show", `${ANTIGA}:src/pages/ReportsPage.tsx`], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

describe("funcionalidade preservada: o que a antiga ReportsPage fazia (7a00b7f42)", () => {
  it.each(PRESERVADAS.map((f) => [`${f.grupo} · ${f.cartao} · ${f.antigo}`, f] as const))("%s tem destino real", (_nome, funcao) => {
    for (const destino of funcao.destinos) {
      expect(existsSync(join(ROOT, destino.arquivo)), `${destino.arquivo} não existe`).toBe(true);
      expect(texto(destino.arquivo), `${destino.arquivo} perdeu «${destino.marcador}»`).toContain(destino.marcador);
    }
  });

  it("as rotas de destino existem no registro de módulos e a de Relatórios continua onde estava", () => {
    const registro = texto(REGISTRO);
    for (const path of ["/dashboard/financeiro", "/dashboard/funil", "/dashboard/tarefas", "/dashboard/produtos", "/dashboard/mensagens", "/dashboard/caixa", "/dashboard/relatorios"]) {
      expect(registro).toContain(`path: "${path}"`);
    }
  });

  it("Movimentações de estoque está de verdade na biblioteca (rótulo, chave, relatório do servidor e catálogo de métricas)", () => {
    expect(texto(BIBLIOTECA)).toMatch(/keys: \["estoque", "movimentacoes_estoque"\]/u);
    expect(texto("backend/api/src/reports/library/index.ts")).toMatch(/^\s*stockMovementsReport,$/mu);
    expect(texto("backend/api/src/reports/catalog/index.ts")).toContain("STOCK_MOVEMENTS_METRICS");
    expect(texto(MOV_RELATORIO)).toContain("STOCK_MOVEMENTS_REPORT_KEY");
    expect(texto("backend/tests/reports-library-routes.test.ts")).toContain("'movimentacoes_estoque'");
  });

  it("a lista fixada confere com o texto da tela antiga (cartões, indicadores, colunas e botões)", () => {
    const antiga = telaAntiga();
    if (antiga === null) return; // retrato sem histórico: a lista fixada acima vale por si.
    for (const funcao of PRESERVADAS) {
      const procurado = funcao.grupo === "exportacao" ? (funcao.antigo === "Imprimir" ? "Imprimir" : funcao.antigo.replace(/^CSV \((.+)\)$/u, "$1")) : funcao.antigo.replace(/^Seção Vendas.*$/u, "SalesReportSection");
      expect(antiga, `«${procurado}» não está na tela antiga`).toContain(procurado);
    }
  });

  it("nenhuma função antiga sem destino real: a lista de defeitos fica vazia e as 17 da L1 estão entre as recuperadas (R-F6-33)", () => {
    expect(DEFEITOS_SEM_DESTINO_REAL).toEqual([]);
    expect(RECUPERADAS.map((f) => `${f.cartao} · ${f.antigo}`)).toEqual([
      "Visão consolidada · CSV (kpis-consolidados.csv)", "Financeiro · Faturas", "Financeiro · CSV (financeiro.csv)", "Financeiro · Imprimir", "CRM · CSV (crm.csv)", "CRM · Imprimir",
      "Tarefas · Total", "Tarefas · Concluídas", "Tarefas · Alta prioridade", "Tarefas · CSV (tarefas.csv)", "Tarefas · Imprimir", "Produtos e serviços · Imprimir", "PDV / Vendas · Itens",
      "Atendimentos (Inbox) · CSV (atendimentos.csv)", "Atendimentos (Inbox) · Imprimir", "Visão consolidada · Últimos 90 dias", "Visão consolidada · Todo o período",
    ]);
    // Destino real é relatório que a biblioteca entrega, não só arquivo escrito.
    expect(texto("backend/api/src/reports/library/index.ts")).toMatch(/^\s*operationalSummaryReport,\n\s*\.\.\.operationalLists,$/mu);
    for (const funcao of PRESERVADAS) expect(funcao.destinos.length, `${funcao.cartao} · ${funcao.antigo}`).toBeGreaterThan(0);
  });
});
