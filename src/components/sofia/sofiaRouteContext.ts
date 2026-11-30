export const SOFIA_ROUTE_CONTEXT: Record<string, { title: string; hint: string; suggestions: string[] }> = {
  "/dashboard": {
    title: "Dashboard",
    hint: "Posso resumir os indicadores e apontar gargalos do dia.",
    suggestions: ["Resumir indicadores", "O que merece atenção hoje?", "Criar plano de ação"],
  },
  "/dashboard/contatos": {
    title: "Contatos",
    hint: "Posso enriquecer cadastros, localizar clientes sem retorno e sugerir segmentações.",
    suggestions: ["Encontrar contatos incompletos", "Sugerir segmentos", "Criar tarefa de follow-up"],
  },
  "/products": {
    title: "Produtos",
    hint: "Posso revisar catálogo, margens e itens sem movimentação.",
    suggestions: ["Ver produtos sem venda", "Analisar margem", "Sugerir kits"],
  },
  "/crm": {
    title: "Funil de vendas",
    hint: "Estou lendo oportunidades paradas e próximos follow-ups.",
    suggestions: ["Priorizar leads", "Sugerir follow-up", "Encontrar gargalos do funil"],
  },
  "/whatsapp": {
    title: "WhatsApp",
    hint: "Posso ajudar com respostas rápidas e triagem de conversas.",
    suggestions: ["Responder conversas pendentes", "Criar resposta rápida", "Listar chats urgentes"],
  },
  "/dashboard/agenda": {
    title: "Agenda",
    hint: "Posso revisar compromissos, atrasos e confirmações.",
    suggestions: ["Confirmar agenda", "Ver horários livres", "Preparar lembretes"],
  },
  "/finance": {
    title: "Financeiro",
    hint: "Posso destacar vencimentos, cobranças e saldo previsto.",
    suggestions: ["Analisar contas vencidas", "Projetar caixa", "Gerar cobrança"],
  },
  "/inventory": {
    title: "Estoque",
    hint: "Posso identificar itens críticos e sugerir reposição.",
    suggestions: ["Ver estoque baixo", "Sugerir compras", "Reservas pendentes"],
  },
  "/pos": {
    title: "PDV",
    hint: "Posso acompanhar caixa, vendas e divergências.",
    suggestions: ["Resumo do caixa", "Auditar vendas", "Ver divergências"],
  },
  "/dashboard/tarefas": {
    title: "Tarefas",
    hint: "Posso organizar prioridades e transformar pendências em próximos passos claros.",
    suggestions: ["Priorizar tarefas", "Listar atrasadas", "Criar rotina do dia"],
  },
  "/relatorios": {
    title: "Relatórios",
    hint: "Posso transformar dados em leitura executiva e pontos de ação.",
    suggestions: ["Gerar resumo executivo", "Comparar períodos", "Encontrar anomalias"],
  },
  "/developers": {
    title: "Developers",
    hint: "Posso orientar testes de API, webhooks e chaves de integração.",
    suggestions: ["Testar endpoint", "Revisar webhook", "Gerar exemplo SDK"],
  },
  "/settings": {
    title: "Configurações",
    hint: "Posso revisar dados da empresa, preferências e segurança da conta.",
    suggestions: ["Revisar configuração", "Checar segurança", "Configurar marca"],
  },
};

export function getSofiaRouteContext(pathname: string) {
  const exact = SOFIA_ROUTE_CONTEXT[pathname];
  if (exact) return exact;

  const prefix = Object.entries(SOFIA_ROUTE_CONTEXT).find(([route]) => pathname.startsWith(`${route}/`));
  if (prefix) return prefix[1];

  return {
    title: "DZ23",
    hint: "Estou acompanhando esta tela e posso sugerir a próxima ação.",
    suggestions: ["Resumir esta tela", "Sugerir próxima ação", "Criar tarefa"],
  };
}
