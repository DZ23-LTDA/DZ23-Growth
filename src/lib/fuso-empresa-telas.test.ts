import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

/*
 * FUSO-TELAS (R-F6-31): VIGIA do dia de negócio nas telas. O dia que a tela mostra, sugere, filtra ou manda é o da EMPRESA ativa
 * (`useBusinessDay`, `useBusinessDayField`, `useSeedDays`, `hojeNoFuso(fusoDaEmpresa)`), nunca o de Brasília escrito no código nem
 * o do computador da pessoa. Esta varredura lê o código de produção de `src/` (nunca comentário) e reprova uso novo de dia fixo.
 *
 * Quatro regras:
 *   fuso-fixo        o texto "America/Sao_Paulo" ou um instante terminado em -03:00 escrito no código
 *   hoje-brasilia    `hojeLocal`, `diasDepoisLocal` ou `FUSO_PADRAO` (o "hoje" fixo de Brasília) sendo usados
 *   dia-do-computador  `new Date().toISOString().slice(…)` (dia em UTC), `getFullYear/getMonth/getDate/getDay` (calendário do
 *                    computador) e `Intl.DateTimeFormat` sem `timeZone` (fuso do computador)
 *   instante-sem-fuso  `new Date(x).toLocaleString/toLocaleDateString/toLocaleTimeString` sem `timeZone`
 *
 * A lista de exceções é FECHADA: cada linha tem arquivo, regra e o motivo. Linha que não acha mais o uso, ou uso fora da lista,
 * reprova. Testes e dados de teste (`*.test.*`, `test-utils*`, `test-fixtures*`, `src/test/**`) ficam de fora.
 */
const ROOT = join(__dirname, "..", "..");

type Regra = "fuso-fixo" | "hoje-brasilia" | "dia-do-computador" | "instante-sem-fuso";

/** arquivo (relativo à raiz) → regra → motivo. */
const SO_EXIBE_BRASILIA = "Só EXIBE o dia e a hora de um instante em Brasília: não decide dia de negócio nem grava. Para empresa fora de Brasília a hora mostrada difere (pendência: o formatador receber o fuso da empresa).";
const SO_EXIBE_COMPUTADOR = "Só EXIBE um instante de evento no relógio do computador da pessoa: não decide dia de negócio nem grava (tela de administração, integração ou atendimento).";
const EXCECOES: Readonly<Record<string, Readonly<Partial<Record<Regra, string>>>>> = {
  // --- exibição de instante em Brasília (pendência de exibição, sem efeito no dia gravado) ---
  "src/features/banking/format.ts": { "fuso-fixo": SO_EXIBE_BRASILIA },
  "src/features/charges/format.ts": { "fuso-fixo": SO_EXIBE_BRASILIA },
  "src/features/crm/OpportunityPanel.tsx": { "fuso-fixo": SO_EXIBE_BRASILIA },
  "src/features/fiscal/detail/labels.ts": { "fuso-fixo": SO_EXIBE_BRASILIA },
  "src/features/fiscal/received/labels.ts": { "fuso-fixo": "Só EXIBE em Brasília o dia de emissão da nota recebida (`SAO_PAULO_DATE`); o prazo da manifestação já conta no dia da empresa." },
  "src/features/inventory/format.ts": { "fuso-fixo": SO_EXIBE_BRASILIA },
  "src/features/parties/format.ts": { "fuso-fixo": SO_EXIBE_BRASILIA },
  "src/features/pos/format.ts": { "fuso-fixo": SO_EXIBE_BRASILIA },
  "src/features/purchases/PurchaseTimeline.tsx": { "fuso-fixo": SO_EXIBE_BRASILIA },
  "src/features/purchases/format.ts": { "fuso-fixo": SO_EXIBE_BRASILIA },
  "src/features/quotes/format.ts": { "fuso-fixo": SO_EXIBE_BRASILIA },
  "src/features/reconciliation/format.ts": { "fuso-fixo": SO_EXIBE_BRASILIA },
  "src/features/sales/ShareQuoteDialog.tsx": { "fuso-fixo": SO_EXIBE_BRASILIA },
  "src/features/service-orders/format.ts": { "fuso-fixo": SO_EXIBE_BRASILIA },
  // --- reserva que só vale se o servidor não mandar o fuso ---
  "src/features/reports/api-exports.ts": { "fuso-fixo": "`FALLBACK_TIME_ZONE` só vale quando o servidor não devolve o fuso da lista; o servidor sempre devolve." },
  // --- a biblioteca de datas e o padrão sem empresa ---
  "src/lib/date-br.ts": {
    "fuso-fixo": "É a biblioteca de datas da tela: define o padrão do produto (Brasília) para quem não tem empresa ativa e o formatador por fuso.",
    "hoje-brasilia": "Define `hojeLocal`, `diasDepoisLocal` e `FUSO_PADRAO`, que as telas não usam mais para dia de negócio (só o teste da própria biblioteca).",
    "dia-do-computador": "`chaveDoMes` e `diasDepoisLocal` fazem conta de calendário (sem fuso) sobre datas já escolhidas; nenhuma tela as usa para o dia de hoje.",
  },
  "src/hooks/useBusinessDay.ts": { "hoje-brasilia": "Sem empresa ativa (tela fora do provedor de empresa, só testes isolados) vale o padrão do produto, o mesmo do servidor para empresa sem fuso gravado." },
  // --- padrão e opções de seleção de fuso (não é "hoje") ---
  "src/pages/SettingsPage.tsx": { "fuso-fixo": "Valor inicial do seletor do fuso da empresa antes de ler o gravado (o servidor grava o escolhido)." },
  "src/pages/settings/business-timezones.ts": { "fuso-fixo": "Lista de fusos que a pessoa pode escolher para a empresa (opções, não dia de negócio)." },
  "src/stores/profileStore.ts": { "fuso-fixo": "Valor inicial da preferência de fuso da PESSOA, não da empresa." },
  "src/stores/serviceSettingsStore.ts": { "fuso-fixo": "Valor inicial da configuração local de atendimento (a pessoa escolhe o fuso)." },
  "src/stores/financialDocumentsStore.ts": { "hoje-brasilia": "Dados de demonstração semeados na loja local: não é dia de negócio gravado." },
  "src/components/inbox/InboxSettingsDialog.tsx": { "fuso-fixo": "Valor inicial do fuso do horário de atendimento da fila; a pessoa escolhe.", "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  // --- agenda: contrato próprio com o servidor (fuso por profissional) ---
  "src/features/appointments/api.ts": { "fuso-fixo": "A Agenda tem contrato próprio: o servidor devolve o fuso de cada profissional (`availability.timeZone`) e a tela só usa este como reserva. Trocar o dia da Agenda é tarefa à parte (pendência)." },
  // --- relógio do computador de propósito (preferência ou conversa da pessoa) ---
  "src/components/integrations/OAuthOperationsPanel.tsx": { "dia-do-computador": "Fuso do computador da pessoa gravado como preferência do agendamento do conector (escolha dela)." },
  "src/components/settings/PasskeysSection.tsx": { "dia-do-computador": "Mostra a data de cadastro da passkey no relógio do computador (exibição)." },
  "src/components/whatsapp/ConversationsPanel.tsx": { "dia-do-computador": "Separador \"Hoje/Ontem\" da conversa no relógio da pessoa que atende (exibição).", "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/lib/date-fields.ts": { "dia-do-computador": "Campo de data e hora local do navegador (`datetime-local`): o valor é o relógio da pessoa e o servidor recebe o instante." },
  "src/lib/inboxSla.ts": { "dia-do-computador": "Horário de atendimento da fila conferido no relógio do computador (pendência do atendimento, fora da data de negócio financeira e fiscal)." },
  "src/pages/LandingPage.tsx": { "dia-do-computador": "Ano do rodapé da página pública (sem empresa)." },
  "src/pages/OperationalIntelligencePage.tsx": { "dia-do-computador": "Mostra a data de um evento da linha do tempo no relógio do computador (exibição)." },
  "src/pages/settings/integration-status.ts": { "dia-do-computador": "Mostra a data e hora de uma verificação de integração (exibição)." },
  "src/services/hooks/useHolidays.ts": { "dia-do-computador": "Ano padrão da consulta pública de feriados (o ano muda no relógio do computador; pendência, só perto de 31/12)." },
  "src/services/public-apis/holidays.service.ts": { "dia-do-computador": "Calendário de feriados públicos: conta de dia da semana sobre o ano pedido, sem empresa." },
  // --- instante exibido no relógio do computador ---
  "src/components/agents/AgentOperationsDialog.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/components/inbox/ConversationPanel.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/components/integrations/IntegrationAuditTrail.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/components/integrations/OAuthConnectionPanel.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/components/integrations/SelfServiceIntegrationPanel.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/components/platform-admin/SecretField.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/components/pos/PosAdvancedTab.tsx": { "instante-sem-fuso": "Colunas \"Quando\" do histórico local do PDV avançado mostram o instante no relógio do computador (exibição); o FILTRO por dia já vale no relógio da empresa." },
  "src/components/pos/PosQuotesPanel.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/components/pos/receiptText.ts": { "instante-sem-fuso": "Hora do comprovante do caixa no relógio do computador do caixa (exibição; pendência: usar o fuso da empresa)." },
  "src/features/inventory/LegacyMobileLists.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/pages/DevelopersPage.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/pages/KnowledgeBasePage.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/pages/MonitoringPage.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/pages/PlansPage.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/pages/SofiaApprovalsPage.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/pages/WhatsappPage.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/pages/admin-master/pages.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/pages/developers/components/LogsTab.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/pages/settings/IntegrationDetailPage.tsx": { "instante-sem-fuso": SO_EXIBE_COMPUTADOR },
  "src/pages/tasks-page.helpers.ts": { "instante-sem-fuso": "Prazo da tarefa em texto no relógio do computador (exibição; o atraso da tarefa já usa o fuso da empresa em `instanteDoPrazo`)." },
};

function arquivosDeProducao(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === "test" ? [] : arquivosDeProducao(full);
    if (!/\.(ts|tsx)$/u.test(name) || /\.test\.(ts|tsx)$|\.d\.ts$/u.test(name)) return [];
    return /(^|-)test-(utils|fixtures|support)/u.test(name) || /-test-support\.ts$/u.test(name) ? [] : [full];
  });
}

function temTimeZone(node: ts.Expression | undefined): boolean {
  if (!node || !ts.isObjectLiteralExpression(node)) return false;
  return node.properties.some((prop) => (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) && prop.name.getText() === "timeZone")
    || node.properties.some((prop) => ts.isSpreadAssignment(prop));
}

function ehNewDate(node: ts.Expression): node is ts.NewExpression {
  return ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Date";
}

export function achadosDoArquivo(file: string, text: string): Set<Regra> {
  const regras = new Set<Regra>();
  const fonte = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visitar = (node: ts.Node): void => {
    const literal = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) ? node.text : null;
    if (literal !== null && (literal === "America/Sao_Paulo" || /-03:00/u.test(literal))) regras.add("fuso-fixo");
    if (ts.isIdentifier(node) && ["hojeLocal", "diasDepoisLocal", "FUSO_PADRAO", "todayInBrazil"].includes(node.text)) regras.add("hoje-brasilia");
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const alvo = node.expression;
      // Intl.DateTimeFormat(...) / new Intl.DateTimeFormat(...) sem timeZone
      if (ts.isPropertyAccessExpression(alvo) && alvo.name.text === "DateTimeFormat" && ts.isIdentifier(alvo.expression) && alvo.expression.text === "Intl"
        && !temTimeZone(node.arguments?.[1])) regras.add("dia-do-computador");
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(alvo)) {
        const nome = alvo.name.text;
        if (["getFullYear", "getMonth", "getDate", "getDay"].includes(nome)) regras.add("dia-do-computador");
        if (["slice", "substring", "split"].includes(nome) && ts.isCallExpression(alvo.expression) && ts.isPropertyAccessExpression(alvo.expression.expression)
          && alvo.expression.expression.name.text === "toISOString" && ehNewDate(alvo.expression.expression.expression) && (alvo.expression.expression.expression.arguments?.length ?? 0) === 0) {
          regras.add("dia-do-computador");
        }
        if (["toLocaleString", "toLocaleDateString", "toLocaleTimeString"].includes(nome) && ehNewDate(alvo.expression) && !temTimeZone(node.arguments[1])) regras.add("instante-sem-fuso");
      }
    }
    ts.forEachChild(node, visitar);
  };
  visitar(fonte);
  return regras;
}

function achadosDoProjeto(): Map<string, Set<Regra>> {
  const achados = new Map<string, Set<Regra>>();
  for (const file of arquivosDeProducao(join(ROOT, "src"))) {
    const regras = achadosDoArquivo(file, readFileSync(file, "utf8"));
    if (regras.size > 0) achados.set(relative(ROOT, file).replaceAll("\\", "/"), regras);
  }
  return achados;
}

describe("FUSO-TELAS: vigia do dia de negócio nas telas", () => {
  const achados = achadosDoProjeto();

  it("a varredura entende as quatro regras (amostras fora do disco)", () => {
    const amostra = (codigo: string) => [...achadosDoArquivo("amostra.ts", codigo)].sort();
    expect(amostra('const a = "America/Sao_Paulo";')).toEqual(["fuso-fixo"]);
    expect(amostra("const a = `${dia}T00:00:00-03:00`;")).toEqual(["fuso-fixo"]);
    expect(amostra("const a = hojeLocal();")).toEqual(["hoje-brasilia"]);
    expect(amostra("const a = new Date().toISOString().slice(0, 10);")).toEqual(["dia-do-computador"]);
    expect(amostra("const a = new Date(base).toISOString().slice(0, 10);")).toEqual([]);
    expect(amostra("const a = d.getDate();")).toEqual(["dia-do-computador"]);
    expect(amostra('const a = new Intl.DateTimeFormat("pt-BR", { day: "2-digit" });')).toEqual(["dia-do-computador"]);
    expect(amostra("const a = Intl.DateTimeFormat().resolvedOptions();")).toEqual(["dia-do-computador"]);
    expect(amostra('const a = new Intl.DateTimeFormat("pt-BR", { timeZone: zone, day: "2-digit" });')).toEqual([]);
    expect(amostra('const a = new Date(x).toLocaleString("pt-BR");')).toEqual(["instante-sem-fuso"]);
    expect(amostra('const a = new Date(x).toLocaleString("pt-BR", { timeZone: zone });')).toEqual([]);
    expect(amostra('// "America/Sao_Paulo" só em comentário\nconst a = 1;')).toEqual([]);
  });

  it("a varredura enxerga as telas", () => {
    expect(arquivosDeProducao(join(ROOT, "src")).map((file) => relative(ROOT, file).replaceAll("\\", "/"))).toEqual(
      expect.arrayContaining(["src/features/sales/SalesDocumentForm.tsx", "src/features/pos/PosSalesReportPanel.tsx", "src/lib/date-br.ts", "src/hooks/useBusinessDay.ts"]),
    );
  });

  it("dia fixo ou do computador só nos arquivos e regras da lista", () => {
    const encontrados = [...achados].flatMap(([arquivo, regras]) => [...regras].map((regra) => `${arquivo} :: ${regra}`)).sort();
    const permitidos = Object.entries(EXCECOES).flatMap(([arquivo, regras]) => Object.keys(regras).map((regra) => `${arquivo} :: ${regra}`)).sort();
    expect(encontrados).toEqual(permitidos);
  });

  it("toda exceção tem motivo", () => {
    for (const [arquivo, regras] of Object.entries(EXCECOES)) {
      for (const [regra, motivo] of Object.entries(regras)) expect(motivo?.trim().length ?? 0, `${arquivo} :: ${regra}`).toBeGreaterThan(15);
    }
  });
});
