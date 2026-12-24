/**
 * F7-K2 (REQ-F7-032, 050 e 075; adendo da DEC-70, §0, §4.2 e §7; ADR-0012): o que cada conexão pode.
 *
 * Conexão = uma autorização de aplicativo (`oauth_grants`) ou uma chave de API. O acesso de uma chamada é
 *   perfil da pessoa, lido agora  ∩  escopo do token  ∩  permissão da conexão (daqui).
 * Nada disto dá acesso: a rota da tela continua conferindo o perfil.
 */
import type { ScopeGroup } from '../../../shared/src/public-scopes.js';
import type { FunctionArea, FunctionCard, FunctionGroup } from '../function-catalog/types.js';

export type ConnectionScope = { tenantId: string; companyId: string };
/** Autorização de aplicativo ou chave de API. O id da conexão é o id dela. */
export type ConnectionKind = 'aplicativo' | 'chave';
/** Grupo E área (R-F7-76): função que chega em área nova não liga sozinha. */
export type ConnectionPair = `${FunctionGroup}.${FunctionArea}`;
/** Três escolhas com o mesmo peso; `personalizado` = marcadas uma a uma. */
export const CONNECTION_CHOICES = ['consultar', 'dia_a_dia', 'tudo'] as const;
export type ConnectionChoice = (typeof CONNECTION_CHOICES)[number];

export interface ConnectionLimits {
  perActionCents: number;
  perDayCents: number;
  invoicesPerDay: number;
  messagesPerDay: number;
  deletionsPerDay: number;
  /** Itens numa ação em massa. */
  bulkItems: number;
}

export const DEFAULT_LIMITS: Readonly<ConnectionLimits> = Object.freeze({
  perActionCents: 500_000, perDayCents: 2_000_000, invoicesPerDay: 50, messagesPerDay: 100, deletionsPerDay: 20, bulkItems: 20,
});
/** Soma de todas as conexões da empresa no dia. */
export const COMPANY_DAY_CENTS = 5_000_000;

export interface ConnectionPermission {
  allowed: ConnectionPair[];
  /** Versão do catálogo que a pessoa autorizou (R-F7-79). */
  catalogVersion: number;
  limits: ConnectionLimits;
}

export interface ConnectionState extends ConnectionScope, ConnectionPermission {
  id: string;
  kind: ConnectionKind;
  name: string;
  /** De quem é: a pessoa da autorização ou a responsável pela chave. */
  ownerId: string;
  /** Falso: conexão de antes da F7-K2, sem escolha. Não alcança o catálogo; o que ela já podia continua igual. */
  configured: boolean;
  /** Desconectada, revogada ou vencida. */
  closed: boolean;
  resource: 'api' | 'mcp';
  /** Grupos que a autorização recebeu. Token renovado com menos fica com menos. */
  grantGroups: ScopeGroup[];
  pausedAt: Date | null;
  pausedBy: string | null;
}

export interface CompanySettings {
  /** Assistentes de IA (MCP) ligados nesta empresa. Nasce desligado. */
  mcpEnabled: boolean;
  dayCents: number;
}

/** O que a conferência precisa da ficha. Uma `FunctionCard` inteira serve. */
export type ConnectionCard = Pick<FunctionCard, 'key' | 'title' | 'route' | 'groups' | 'area' | 'risk' | 'since' | 'exception' | 'maxItems' | 'deletes'>;

export type RefusalReason =
  | 'conexao_encerrada' | 'conexao_pausada' | 'assistentes_desligados' | 'desligamento_geral' | 'funcao_nao_ligada' | 'funcao_nova';
export type TouchReason =
  | 'sempre_na_tela' | 'valor_desconhecido' | 'limite_por_acao' | 'limite_do_dia' | 'limite_da_empresa'
  | 'limite_de_notas' | 'limite_de_mensagens' | 'limite_de_exclusoes' | 'itens_demais';

export type UseRefused = { status: 'recusado'; reason: RefusalReason; message: string };
export type UseNeedsTouch = { status: 'precisa_toque'; reason: TouchReason; message: string };
/** `connectionName`: o nome do cliente agora, para a trilha dizer quem fez. */
export type UseCheck = { status: 'ok'; connectionName?: string } | UseRefused | UseNeedsTouch;

const REFUSED: Readonly<Record<RefusalReason, string>> = {
  conexao_encerrada: 'Esta conexão foi desligada.',
  conexao_pausada: 'Esta conexão está pausada no DZ23.',
  assistentes_desligados: 'Os assistentes de IA estão desligados nesta empresa.',
  desligamento_geral: 'As ações automáticas estão desligadas nesta empresa.',
  funcao_nao_ligada: 'Esta conexão não tem esta função ligada. Ligue o grupo e a área dela no DZ23.',
  funcao_nova: 'Esta função é mais nova que a autorização desta conexão. Confira as novidades da conexão no DZ23 para ligar.',
};
const TOUCH: Readonly<Record<TouchReason, string>> = {
  sempre_na_tela: 'Esta ação só termina com o toque de uma pessoa no DZ23.',
  valor_desconhecido: 'Não dá para saber o valor antes. Confirme no DZ23.',
  limite_por_acao: 'O valor passa do limite por ação desta conexão. Confirme no DZ23.',
  limite_do_dia: 'O valor passa do limite do dia desta conexão. Confirme no DZ23.',
  limite_da_empresa: 'O valor passa do limite do dia somado de todas as conexões da empresa. Confirme no DZ23.',
  limite_de_notas: 'Passou do limite de notas do dia desta conexão. Confirme no DZ23.',
  limite_de_mensagens: 'Passou do limite de mensagens do dia desta conexão. Confirme no DZ23.',
  limite_de_exclusoes: 'Passou do limite de exclusões do dia desta conexão. Confirme no DZ23.',
  itens_demais: 'São itens demais para uma ação só. Confirme no DZ23.',
};
export const refused = (reason: RefusalReason): UseRefused => ({ status: 'recusado', reason, message: REFUSED[reason] });
export const needsTouch = (reason: TouchReason): UseNeedsTouch => ({ status: 'precisa_toque', reason, message: TOUCH[reason] });

/** O que uma ação gasta dos limites. */
export interface ActionUsage {
  /** `null` = a ficha não soube dizer. */
  cents: number | null;
  invoices: number;
  messages: number;
  deletions: number;
  items: number;
  maxItems: number | undefined;
}
/** O que já foi gasto no dia. */
export interface DayUsage { connectionCents: number; companyCents: number; invoices: number; messages: number; deletions: number }

export type ConnectionErrorCode =
  | 'CONNECTION_NOT_FOUND' | 'CONNECTION_OWNER_ONLY' | 'CONNECTION_ADMIN_REQUIRED' | 'CONNECTION_ABOVE_PROFILE' | 'CONNECTION_SESSION_NOT_RECENT'
  | 'CONNECTION_FUNCTION_UNKNOWN' | 'CONNECTION_CATALOG_CHANGED';

const ERRORS: Readonly<Record<ConnectionErrorCode, readonly [status: number, message: string]>> = {
  CONNECTION_NOT_FOUND: [404, 'Registro não encontrado.'],
  CONNECTION_OWNER_ONLY: [403, 'Só a própria pessoa da conexão pode ligar mais funções nela. Você pode desligar ou pausar.'],
  CONNECTION_ADMIN_REQUIRED: [403, 'Só o dono ou um administrador da empresa pode fazer isto.'],
  CONNECTION_ABOVE_PROFILE: [403, 'O seu perfil não alcança uma das funções marcadas. A conexão nunca pode mais do que você.'],
  CONNECTION_SESSION_NOT_RECENT: [403, 'Por segurança, entre de novo no DZ23 para dar mais poder a uma conexão.'],
  CONNECTION_FUNCTION_UNKNOWN: [422, 'Uma das funções marcadas não existe.'],
  CONNECTION_CATALOG_CHANGED: [409, 'A lista de funções mudou desde que a tela foi aberta. Confira de novo.'],
};

export class ConnectionError extends Error {
  readonly statusCode: number;
  readonly expose = true;

  constructor(readonly code: ConnectionErrorCode) {
    super(ERRORS[code][1]);
    this.name = 'ConnectionError';
    this.statusCode = ERRORS[code][0];
  }
}

/** Uso errado da porta da reserva: é defeito de quem chamou, nunca resposta para a pessoa. */
export class ConnectionUsageError extends Error {
  constructor(readonly code: 'CONNECTION_USAGE_INVALID' | 'CONNECTION_USAGE_CONFLICT' | 'CONNECTION_USAGE_CLOSED' | 'CONNECTION_USAGE_RUNNING' | 'CONNECTION_USAGE_NOT_FOUND' | 'CONNECTION_USAGE_ISOLATION', detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'ConnectionUsageError';
  }
}
