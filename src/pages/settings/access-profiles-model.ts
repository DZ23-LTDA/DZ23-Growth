import {
  ACCESS_ACTIONS,
  ACCESS_RESOURCES,
  supportsOwnOnly,
  type AccessAction,
  type AccessGrant,
  type AccessResource,
  type AccessScopes,
} from "../../../backend/shared/src/access-control";
import { canOpenModule, menuEntries } from "@/app/modules/registry";
import { canAccess } from "@/features/access/useAccess";
import { ApiError } from "@/lib/http/ApiError";
import type { AccessProfileDto, AccessProfileInput } from "@/services/access-profiles.service";

/**
 * F1-C5 — regras puras da tela "Usuários e perfis": rótulos, a matriz recurso × ações em edição,
 * a prévia "O que esta pessoa vê" e a explicação de cada erro do servidor com o próximo passo.
 * Quem valida e decide é o servidor; nada aqui libera acesso.
 */

export const RESOURCE_LABELS: Readonly<Record<AccessResource, string>> = {
  customers: "Clientes",
  products: "Produtos e serviços",
  sales: "Vendas",
  purchases: "Compras",
  inventory: "Estoque",
  pos: "Caixa (PDV)",
  finance_receivables: "Contas a receber",
  finance_payables: "Contas a pagar",
  bank_accounts: "Contas bancárias",
  fiscal: "Notas fiscais",
  reports: "Relatórios",
  inbox: "Atendimento",
  tasks: "Tarefas",
  calendar: "Agenda",
  documents: "Documentos",
  contracts: "Contratos",
  sofia: "Sofia (assistente)",
  settings: "Configurações",
  users: "Usuários e perfis",
  audit: "Histórico de alterações",
  suppliers: "Fornecedores",
  commissions: "Comissões",
  credit_checks: "Consulta de crédito",
  data_imports: "Importação de dados",
  privacy_requests: "Pedidos de privacidade (LGPD)",
  charges: "Cobranças",
  reconciliation: "Conciliação bancária",
  payment_batches: "Pagamentos em lote",
  finance_setup: "Configurações do financeiro",
  fiscal_setup: "Configurações fiscais",
  fiscal_received: "Notas recebidas",
  service_orders: "Ordens de serviço",
};

/**
 * F3-A1 — o que cada ação libera nas áreas do financeiro novo (mesmo significado do servidor, em
 * backend/api/src/access-control/presets.ts). Texto de apoio da matriz; quem decide é o servidor.
 */
export const RESOURCE_DESCRIPTIONS: Readonly<Partial<Record<AccessResource, string>>> = {
  charges: "Criar gera a cobrança (boleto, Pix ou link de cartão); Editar reemite; Excluir cancela.",
  reconciliation:
    "Criar importa extrato e concilia; Editar ignora linha e mantém as regras; Aprovar desfaz uma conciliação.",
  payment_batches: "Criar monta o lote e lança boleto do DDA; Aprovar aprova o lote; Editar envia o lote já aprovado.",
  finance_setup:
    "Editar muda categorias, centros de custo, régua de cobrança, alçadas, juros e multa padrão e o DRE gerencial.",
  fiscal:
    "Ver lista e baixa XML e PDF; Criar emite a nota; Editar faz carta de correção, reconsulta e reenvia o e-mail; Excluir cancela e inutiliza.",
  fiscal_setup:
    "Editar muda dados fiscais, certificado, ambiente e regras por operação; Aprovar liga a produção e a emissão automática.",
  fiscal_received: "Editar manifesta e dá ciência da nota; Criar lança a conta a pagar sugerida.",
  // F5-A1: o que cada ação libera em compras, estoque, caixa, agenda e ordens de serviço.
  purchases:
    "Criar faz cotação, pedido, recebimento e entrada por XML; Editar muda rascunho e registra a conferência; Excluir cancela pedido ou recebimento em rascunho; Aprovar aprova o pedido (alçada), aceita divergência da conferência e devolve compra.",
  inventory:
    "Criar lança movimento manual, transferência, reserva e ordem de produção; Editar muda depósitos, lotes, ficha técnica, mínimo/máximo e contagem; Excluir cancela reserva e produção em rascunho; Aprovar aprova o inventário (ajuste) e libera bloqueio.",
  pos: "Criar vende, abre o turno e faz sangria e suprimento; Editar fecha o turno; Excluir cancela venda; Aprovar reabre o turno, aceita divergência, força o fechamento com venda offline pendente, configura terminais e liga a venda offline. \"Só os próprios\" = vendas e turnos do próprio operador.",
  calendar: "Agendamentos. \"Só os próprios\" = os agendamentos em que a pessoa é o profissional.",
  service_orders:
    "Criar abre a OS; Editar executa (checklist, fotos, apontamento, peças e aceite) e, com Criar na Agenda, agenda a OS; Excluir cancela; Aprovar fatura. \"Só os próprios\" = OS em que a pessoa é o técnico ou o vendedor.",
  // F6-A1: o que cada ação libera nos relatórios.
  reports:
    "Ver abre a biblioteca e o que foi compartilhado com a empresa (cada relatório ainda pede o acesso da área de origem), salva visão própria e exporta o que vê; Criar faz relatório personalizado, visão e pedido de envio agendado; Editar muda o que criou e, sem \"só os próprios\", compartilha com a empresa; Excluir arquiva; Aprovar autoriza o envio agendado. \"Só os próprios\" = os próprios relatórios, visões, exportações e envios.",
};

export const ACTION_LABELS: Readonly<Record<AccessAction, string>> = {
  view: "Ver",
  create: "Criar",
  edit: "Editar",
  delete: "Excluir",
  approve: "Aprovar",
};

/** Ordem de exibição da matriz: a do servidor. */
export const MATRIX_RESOURCES: readonly AccessResource[] = ACCESS_RESOURCES;
export const MATRIX_ACTIONS: readonly AccessAction[] = ACCESS_ACTIONS;

/** DEC-83: dito na tela para o dono da empresa não supor o contrário. */
export const UNIT_REACH_NOTE =
  "Quem é de uma unidade vê a empresa inteira em vendas, oportunidades, contratos, pessoas, financeiro, notas e documentos. A unidade separa estoque, caixa, agenda, ordens de serviço, compras, tarefas e relatórios.";

/** Por que a caixa "só os próprios" não aparece nestas áreas. */
export const COMPANY_WIDE_NOTE =
  "Em algumas áreas não há \"só os próprios\", porque o que está nelas é da empresa, e não de uma pessoa: contas bancárias, conciliação, lotes, estoque e configurações, por exemplo.";

/** Áreas do perfil em que a marca antiga "só os próprios" não vale mais: ficam fechadas até alguém escolher. */
export function closedByOwnOnly(grants: readonly AccessGrant[]): AccessResource[] {
  return grants.filter((grant) => grant.ownOnly && grant.actions.length > 0 && !supportsOwnOnly(grant.resource)).map((grant) => grant.resource);
}

export const areaNames = (resources: readonly AccessResource[]): string => resources.map((resource) => RESOURCE_LABELS[resource]).join(", ");

/** Perfil em edição. `id` nulo = perfil novo (ou cópia). */
export interface ProfileDraft {
  id: string | null;
  name: string;
  isSystem: boolean;
  isOwnerPreset: boolean;
  grants: Partial<Record<AccessResource, { actions: AccessAction[]; ownOnly: boolean }>>;
  scopes: AccessScopes;
}

export function emptyDraft(): ProfileDraft {
  return {
    id: null,
    name: "",
    isSystem: false,
    isOwnerPreset: false,
    grants: {},
    scopes: { bankAccountIds: "all", costCenterIds: "all" },
  };
}

export function draftFromProfile(profile: AccessProfileDto): ProfileDraft {
  const grants: ProfileDraft["grants"] = {};
  for (const grant of profile.grants) {
    grants[grant.resource] = { actions: [...grant.actions], ownOnly: grant.ownOnly };
  }
  return {
    id: profile.id,
    name: profile.name,
    isSystem: profile.isSystem,
    isOwnerPreset: profile.isSystem && profile.presetKey === "dono",
    grants,
    scopes: {
      bankAccountIds: profile.scopes.bankAccountIds === "all" ? "all" : [...profile.scopes.bankAccountIds],
      costCenterIds: profile.scopes.costCenterIds === "all" ? "all" : [...profile.scopes.costCenterIds],
    },
  };
}

/** "Duplicar perfil": a cópia é um perfil próprio novo, editável, com as mesmas concessões. */
export function duplicateDraft(draft: ProfileDraft): ProfileDraft {
  const grants: ProfileDraft["grants"] = {};
  if (draft.isOwnerPreset) {
    // O "Dono" pronto vale tudo sem listar concessões; a cópia lista tudo, mas não é dona.
    for (const resource of MATRIX_RESOURCES) grants[resource] = { actions: [...MATRIX_ACTIONS], ownOnly: false };
  } else {
    for (const [resource, grant] of Object.entries(draft.grants)) {
      if (grant) grants[resource as AccessResource] = { actions: [...grant.actions], ownOnly: grant.ownOnly };
    }
  }
  return {
    ...draft,
    id: null,
    name: `Cópia de ${draft.name}`,
    isSystem: false,
    isOwnerPreset: false,
    grants,
    scopes: {
      bankAccountIds: draft.scopes.bankAccountIds === "all" ? "all" : [...draft.scopes.bankAccountIds],
      costCenterIds: draft.scopes.costCenterIds === "all" ? "all" : [...draft.scopes.costCenterIds],
    },
  };
}

export function hasAction(draft: ProfileDraft, resource: AccessResource, action: AccessAction): boolean {
  if (draft.isOwnerPreset) return true;
  return draft.grants[resource]?.actions.includes(action) ?? false;
}

export function isOwnOnly(draft: ProfileDraft, resource: AccessResource): boolean {
  return draft.grants[resource]?.ownOnly ?? false;
}

/**
 * Marca ou desmarca uma ação. Não existe criar/editar/excluir/aprovar sem ver: marcar qualquer
 * outra marca "Ver"; desmarcar "Ver" tira o recurso inteiro.
 */
export function toggleAction(draft: ProfileDraft, resource: AccessResource, action: AccessAction, checked: boolean): ProfileDraft {
  const current = draft.grants[resource] ?? { actions: [], ownOnly: false };
  let actions: AccessAction[];
  if (checked) {
    actions = [...new Set<AccessAction>([...current.actions, "view", action])];
  } else if (action === "view") {
    actions = [];
  } else {
    actions = current.actions.filter((item) => item !== action);
  }
  const grants = { ...draft.grants };
  if (actions.length === 0) delete grants[resource];
  else grants[resource] = { actions: MATRIX_ACTIONS.filter((item) => actions.includes(item)), ownOnly: current.ownOnly };
  return { ...draft, grants };
}

export function toggleOwnOnly(draft: ProfileDraft, resource: AccessResource, checked: boolean): ProfileDraft {
  const current = draft.grants[resource];
  if (!current) return draft;
  return { ...draft, grants: { ...draft.grants, [resource]: { ...current, ownOnly: checked } } };
}

/** Resolve a marca antiga: `all` libera a empresa inteira na área; `none` tira a área do perfil. Só quem administra escolhe. */
export function resolveClosedArea(draft: ProfileDraft, resource: AccessResource, choice: "all" | "none"): ProfileDraft {
  if (choice === "all") return toggleOwnOnly(draft, resource, false);
  const grants = { ...draft.grants };
  delete grants[resource];
  return { ...draft, grants };
}

/** Corpo de `POST/PUT /api/access/profiles`, na ordem do servidor. */
export function toInput(draft: ProfileDraft): AccessProfileInput {
  const grants: AccessGrant[] = [];
  for (const resource of MATRIX_RESOURCES) {
    const grant = draft.grants[resource];
    if (!grant || grant.actions.length === 0) continue;
    grants.push({ resource, actions: MATRIX_ACTIONS.filter((action) => grant.actions.includes(action)), ownOnly: grant.ownOnly });
  }
  return { name: draft.name.trim(), grants, scopes: draft.scopes };
}

export interface ScopeNames {
  bankAccounts?: Readonly<Record<string, string>>;
  costCenters?: Readonly<Record<string, string>>;
}

export interface AccessPreview {
  screens: string[];
  notes: string[];
}

/** "O que esta pessoa vê": as telas do menu que o perfil abre e os limites dentro delas. */
export function previewVisibleScreens(draft: ProfileDraft, names: ScopeNames = {}): AccessPreview {
  const access = {
    profileId: draft.id ?? "rascunho",
    profileName: draft.name || "Perfil",
    isOwner: draft.isOwnerPreset,
    grants: toInput(draft).grants,
    scopes: draft.scopes,
  };
  const screens = menuEntries()
    .filter((entry) => canOpenModule(entry, (resource, action) => canAccess(access, resource, action)))
    .map((entry) => entry.label);

  const notes: string[] = [];
  if (draft.isOwnerPreset) {
    notes.push("Pode tudo na empresa, inclusive dar e tirar acesso de outras pessoas.");
    return { screens, notes };
  }
  for (const resource of MATRIX_RESOURCES) {
    const grant = draft.grants[resource];
    if (grant?.ownOnly && grant.actions.length > 0 && supportsOwnOnly(resource)) {
      notes.push(`Em ${RESOURCE_LABELS[resource]}, só os registros que a própria pessoa criou.`);
    }
  }
  const listNames = (ids: readonly string[], map: Readonly<Record<string, string>> = {}) =>
    ids.map((id) => map[id] ?? id).join(", ");
  if (draft.scopes.bankAccountIds !== "all") {
    notes.push(`No financeiro, só as contas bancárias: ${listNames(draft.scopes.bankAccountIds, names.bankAccounts)}.`);
  }
  if (draft.scopes.costCenterIds !== "all") {
    notes.push(`No financeiro, só os centros de custo: ${listNames(draft.scopes.costCenterIds, names.costCenters)}.`);
  }
  return { screens, notes };
}

export interface ExplainedError {
  reason: string;
  next: string;
}

const KNOWN_ERRORS: Readonly<Record<string, ExplainedError>> = {
  ACCESS_OWN_ONLY_UNSUPPORTED: {
    reason: "Uma das áreas escolhidas é da empresa inteira e não aceita \"só os próprios registros\".",
    next: "Veja o aviso no alto do perfil: em cada área listada, libere a empresa inteira ou tire o acesso, e salve de novo.",
  },
  PROFILE_NAME_TAKEN: {
    reason: "Já existe um perfil com este nome nesta empresa.",
    next: "Escolha outro nome e salve de novo.",
  },
  PROFILE_SYSTEM_IMMUTABLE: {
    reason: "Perfil pronto não muda nem pode ser excluído.",
    next: "Use \"Duplicar perfil\" para criar um perfil próprio a partir dele e altere a cópia.",
  },
  PROFILE_IN_USE: {
    reason: "Este perfil está em uso por pelo menos uma pessoa da empresa.",
    next: "Troque o perfil dessas pessoas em \"Pessoas e perfis\" e depois exclua.",
  },
  LAST_OWNER: {
    reason: "A empresa precisa de pelo menos um dono.",
    next: "Dê o perfil Dono a outra pessoa antes de mudar o perfil deste dono.",
  },
  MEMBER_PROFILE_FROM_TENANT_ROLE: {
    reason: "O acesso desta pessoa vem do papel dela no grupo de empresas (dono ou administrador) e não muda por perfil.",
    next: "Para mudar, altere o papel dela em Configurações › Equipe.",
  },
  ACCESS_OWNER_REQUIRED: {
    reason: "Só um dono pode dar o perfil Dono ou mudar o perfil de outro dono.",
    next: "Peça a um dono da empresa para fazer esta troca.",
  },
  ACCESS_ACCOUNTANT_OWNER_REQUIRED: {
    reason: "Só um dono pode dar ou tirar o perfil Contador, que registra as decisões fiscais da empresa.",
    next: "Peça a um dono da empresa para fazer esta troca.",
  },
  ACCESS_ACTION_DENIED: {
    reason: "O seu perfil não pode gerenciar usuários e perfis.",
    next: "Peça a quem administra a empresa para fazer a mudança ou liberar este acesso para você.",
  },
  PROFILE_NOT_FOUND: {
    reason: "Este perfil não existe mais nesta empresa.",
    next: "Atualize a página: ele pode ter sido excluído por outra pessoa.",
  },
  MEMBER_NOT_FOUND: {
    reason: "Esta pessoa não faz mais parte da empresa.",
    next: "Atualize a página para ver a equipe atual.",
  },
};

function serverCodeOf(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  const code = error.details?.serverCode;
  return typeof code === "string" ? code : null;
}

/** Motivo do erro em português claro e o que a pessoa faz em seguida. */
export function explainAccessProfileError(error: unknown): ExplainedError {
  const code = serverCodeOf(error);
  if (code && KNOWN_ERRORS[code]) return KNOWN_ERRORS[code];
  if (error instanceof ApiError) {
    if (error.code === "validation") {
      return {
        reason: "Algum dado do perfil não foi aceito.",
        next: "Confira o nome (até 80 letras) e marque pelo menos uma ação em cada recurso escolhido.",
      };
    }
    if (error.code === "forbidden") return KNOWN_ERRORS.ACCESS_ACTION_DENIED;
    if (error.code === "rate_limited") {
      return { reason: "Muitas mudanças seguidas.", next: "Espere um minuto e tente de novo." };
    }
  }
  return {
    reason: "Não foi possível salvar agora.",
    next: "Confira a internet e tente de novo em instantes.",
  };
}
