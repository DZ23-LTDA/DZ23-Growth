import type { MissionId } from "../../../backend/shared/src/onboarding-missions";

/**
 * Missões de primeiro uso (F1-A5 criou os ids e os conjuntos por ramo; F1-F2 completa com
 * textos, "por que importa" e o destino de cada missão).
 *
 * Ids, conjuntos por ramo e fase de disponibilidade vêm da fonte única compartilhada com o
 * servidor (`backend/shared/src/onboarding-missions.ts`): quem decide o progresso e quais
 * missões existem é o servidor (`GET /api/onboarding/missions`); aqui ficam só o texto e o destino.
 */
export {
  COMMON_MISSIONS,
  MISSION_ACCESS,
  MISSION_AVAILABLE_FROM,
  MISSION_IDS,
  MISSION_MODULE,
  MISSION_SETS,
  isMissionId,
  missionSetFor,
} from "../../../backend/shared/src/onboarding-missions";
export type {
  MissionId,
  MissionStatus,
  MissionView,
  MissionsResponse,
} from "../../../backend/shared/src/onboarding-missions";

export interface MissionCatalogEntry {
  title: string;
  /** "Por que importa", em uma frase. */
  why: string;
  /** Texto do botão que leva ao formulário ou à tela certa. */
  actionLabel: string;
  /** Caminho de um módulo do registro (`MODULE_REGISTRY`) que já funciona nesta fase. */
  path: string;
  /** Parâmetros da URL. `novo=1` abre o formulário de novo registro (o mesmo que a G3 usa). */
  query?: Readonly<Record<string, string>>;
}

export const MISSION_CATALOG: Readonly<Record<MissionId, MissionCatalogEntry>> = {
  empresa: {
    title: "Complete os dados da empresa",
    why: "Razão social e cidade aparecem nos seus documentos e o ramo ajusta o sistema ao seu negócio.",
    actionLabel: "Completar dados",
    path: "/dashboard/configuracoes",
    query: { section: "empresa" },
  },
  equipe: {
    title: "Convide alguém da equipe",
    why: "Cada pessoa entra com o próprio acesso e você vê quem fez o quê.",
    actionLabel: "Convidar pessoa",
    path: "/dashboard/configuracoes",
    query: { section: "equipe" },
  },
  primeiro_cliente: {
    title: "Cadastre seu primeiro cliente",
    why: "Com o cliente cadastrado você vende, cobra e conversa com ele sem redigitar dados.",
    actionLabel: "Cadastrar cliente",
    path: "/dashboard/contatos",
    query: { novo: "1" },
  },
  primeiro_produto: {
    title: "Cadastre seu primeiro produto",
    why: "O produto cadastrado entra nas vendas, no caixa e no controle de estoque.",
    actionLabel: "Cadastrar produto",
    path: "/dashboard/produtos",
    query: { novo: "1" },
  },
  primeiro_servico: {
    title: "Cadastre seu primeiro serviço",
    why: "Com o serviço e o preço cadastrados você monta orçamentos e vendas em poucos cliques.",
    actionLabel: "Cadastrar serviço",
    path: "/dashboard/produtos",
    query: { novo: "1", tipo: "servico" },
  },
  primeira_venda_caixa: {
    title: "Faça sua primeira venda no caixa",
    why: "Vender pelo caixa registra o dinheiro do dia e baixa o estoque sozinho.",
    actionLabel: "Abrir o caixa",
    path: "/dashboard/caixa",
  },
  primeiro_compromisso: {
    title: "Marque seu primeiro compromisso",
    why: "A agenda organiza seus atendimentos e lembra você do que vem a seguir.",
    actionLabel: "Marcar compromisso",
    path: "/dashboard/agenda",
    query: { novo: "1" },
  },
  primeira_compra: {
    title: "Registre sua primeira compra",
    why: "Registrar as compras mostra quanto custa produzir e o que você deve aos fornecedores.",
    actionLabel: "Registrar compra",
    path: "/dashboard/compras",
    query: { novo: "1" },
  },
  whatsapp: {
    title: "Conecte o WhatsApp da empresa",
    why: "As conversas com clientes chegam ao Atendimento e ficam guardadas com a empresa.",
    actionLabel: "Conectar WhatsApp",
    path: "/dashboard/configuracoes",
    query: { section: "whatsapp" },
  },
  // F2-I1: valem a partir da F2 (o formulário único de orçamento e venda, G3); contam no domínio novo.
  primeiro_orcamento: {
    title: "Faça seu primeiro orçamento",
    why: "O orçamento aprovado vira venda em um clique, sem digitar tudo de novo.",
    actionLabel: "Criar orçamento",
    path: "/dashboard/vendas",
    query: { novo: "orcamento" },
  },
  primeira_venda: {
    title: "Registre sua primeira venda",
    why: "A venda registrada gera a conta a receber e aparece no cliente e nos relatórios.",
    actionLabel: "Registrar venda",
    path: "/dashboard/vendas",
    query: { novo: "venda" },
  },
  // F3-I8: o caminho do dinheiro; valem a partir da F3 (as telas de destino entram no menu na virada J1).
  conta_bancaria: {
    title: "Cadastre sua conta do banco",
    why: "Com a conta cadastrada o Início mostra o seu saldo de hoje e o que entra e sai nos próximos dias.",
    actionLabel: "Cadastrar conta",
    path: "/dashboard/bancos",
    query: { novo: "conta" },
  },
  extrato_importado: {
    title: "Traga o extrato (OFX ou conectando o banco)",
    why: "Com o extrato aqui o DZ23 confere o que o banco mostra com o que você lançou.",
    actionLabel: "Trazer extrato",
    path: "/dashboard/conciliacao",
    query: { aba: "conciliar" },
  },
  primeiras_conciliadas: {
    title: "Concilie as primeiras linhas",
    why: "Conciliar liga cada linha do extrato a um lançamento e mostra o que ainda falta registrar.",
    actionLabel: "Conciliar linhas",
    path: "/dashboard/conciliacao",
    query: { aba: "conciliar" },
  },
  primeira_cobranca: {
    title: "Gere sua primeira cobrança",
    why: "A cobrança por Pix, boleto ou link dá baixa sozinha quando o cliente paga.",
    actionLabel: "Gerar cobrança",
    path: "/dashboard/cobrancas",
    query: { novo: "1" },
  },
  // F4-PEND-SRV (I7): vale a partir da F4 (as Configurações fiscais ficam dentro de Configurações; a virada J1 liga a missão).
  emissao_notas: {
    title: "Configure a emissão de notas",
    why: "Com o emissor ligado e o certificado A1 enviado, a venda vira nota fiscal com um clique.",
    actionLabel: "Configurar notas",
    path: "/dashboard/configuracoes/fiscal",
  },
  // F5-H3: valem a partir da F5 (a virada J1 liga a fase e as telas de destino no menu do ramo); cada uma só no ramo que usa a tela.
  primeiro_deposito: {
    title: "Cadastre o primeiro depósito e o saldo inicial",
    why: "Com o depósito e o saldo inicial lançados, o estoque sai do zero e cada venda passa a baixar o que existe de verdade.",
    actionLabel: "Cadastrar depósito",
    path: "/dashboard/configuracoes/estoque",
  },
  primeira_entrada_compra: {
    title: "Faça a primeira entrada de compra",
    why: "Receber a compra no estoque guarda o custo da mercadoria e mostra quanto você deve ao fornecedor.",
    actionLabel: "Receber compra",
    path: "/dashboard/compras",
    query: { aba: "recebimentos" },
  },
  primeiro_turno_caixa: {
    title: "Abra o primeiro turno do caixa",
    why: "O turno aberto registra o dinheiro do dia e confere, no fechamento, o que entrou em cada forma de pagamento.",
    actionLabel: "Abrir o turno",
    path: "/dashboard/caixa",
  },
  primeira_os: {
    title: "Abra a primeira OS",
    why: "A ordem de serviço guarda o que foi pedido, as peças e as horas, e vira cobrança quando você fatura.",
    actionLabel: "Abrir uma OS",
    path: "/dashboard/ordens-de-servico",
    query: { novo: "1" },
  },
  primeira_visao_relatorio: {
    title: "Salve sua primeira visão de relatório",
    why: "Com o período e os filtros guardados, o relatório que você mais usa abre pronto com um clique.",
    actionLabel: "Abrir a Biblioteca",
    path: "/dashboard/relatorios",
    query: { aba: "biblioteca" },
  },
};

/**
 * F1-FIX7 item 8: entrada do catálogo só para id conhecido (próprio do objeto, nunca `__proto__`,
 * `constructor` etc.). O servidor pode mandar uma missão que esta versão do app não conhece.
 */
export function missionCatalogEntry(id: string): MissionCatalogEntry | null {
  return Object.hasOwn(MISSION_CATALOG, id) ? MISSION_CATALOG[id as MissionId] : null;
}

/** Endereço que o botão da missão abre (id desconhecido: o Início). */
export function missionHref(id: MissionId): string {
  const entry = missionCatalogEntry(id);
  if (!entry) return "/dashboard";
  const query = entry.query ? new URLSearchParams(entry.query).toString() : "";
  return query ? `${entry.path}?${query}` : entry.path;
}
