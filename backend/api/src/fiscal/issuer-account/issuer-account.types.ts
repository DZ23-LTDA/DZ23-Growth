import type { EncryptedCredentialEnvelope, IntegrationConnectionStatus } from '../../integration-connections/integration-connection.types.js';

export interface IssuerScope {
  tenantId: string;
  companyId: string;
}

/** Por que a conta ainda não ficou pronta. Só o código vai para o banco, o log e a tela; nunca a resposta do emissor. */
export const ISSUER_ERROR_CODES = [
  'SERVIDOR_SEM_CHAVE',
  'MOTOR_FORA_DO_AR',
  'MOTOR_OCUPADO',
  'CREDENCIAL_RECUSADA',
  'SEM_PERMISSAO',
  'PEDIDO_RECUSADO',
  'RESPOSTA_INVALIDA',
  'CONTA_JA_EXISTE',
  'NOME_EM_USO',
  'CHAVE_PERDIDA',
  'CHAVE_RECUSADA',
  'CHAVE_ILEGIVEL',
  'FALHA_INTERNA',
] as const;
export type IssuerErrorCode = (typeof ISSUER_ERROR_CODES)[number];

/** Códigos que a repetição sozinha não resolve hoje: a tela diz logo que não deu, e quem opera é avisado. As tentativas seguem. */
export const ISSUER_NEEDS_OPERATOR: ReadonlySet<IssuerErrorCode> = new Set<IssuerErrorCode>([
  'SERVIDOR_SEM_CHAVE', 'CREDENCIAL_RECUSADA', 'SEM_PERMISSAO', 'PEDIDO_RECUSADO', 'NOME_EM_USO', 'CHAVE_PERDIDA',
]);

/** O que quem opera lê no log do worker, com a situação exata. */
export const ISSUER_OPERATOR_MESSAGE: Readonly<Record<IssuerErrorCode, string>> = Object.freeze({
  SERVIDOR_SEM_CHAVE: 'falta OPEN_NOTAS_BR_CONSUMER_KEY no worker fiscal; nenhuma conta é criada',
  MOTOR_FORA_DO_AR: 'o emissor não respondeu; o DZ23 tenta de novo sozinho',
  MOTOR_OCUPADO: 'o emissor pediu para esperar; o DZ23 tenta de novo sozinho',
  CREDENCIAL_RECUSADA: 'o emissor recusou a credencial do DZ23 (vencida, revogada ou errada); confira OPEN_NOTAS_BR_CONSUMER_KEY',
  SEM_PERMISSAO: 'a credencial do DZ23 não tem o escopo pedido no emissor (precisa de tenants e leitura)',
  PEDIDO_RECUSADO: 'o emissor recusou o pedido como inválido; confira a versão do contrato',
  RESPOSTA_INVALIDA: 'o emissor respondeu fora do contrato; confira a versão dele',
  CONTA_JA_EXISTE: 'a conta já existe no emissor',
  NOME_EM_USO: 'o nome da conta desta empresa já é de outro projeto no emissor; nada foi usado',
  CHAVE_PERDIDA: 'a conta existe no emissor, mas a chave dela não chegou ao DZ23; siga o procedimento de chave perdida',
  CHAVE_RECUSADA: 'o emissor recusou a chave desta empresa (trocada, revogada ou conta suspensa); nada foi trocado; siga o procedimento de chave recusada',
  CHAVE_ILEGIVEL: 'a chave guardada desta empresa não abre com o JWT_SECRET atual; nada foi trocado; siga o procedimento de chave que não abre',
  FALHA_INTERNA: 'falha do próprio DZ23 ao preparar a conta; veja o erro do worker',
});

/** Conta pronta cuja chave deixou de servir. O DZ23 avisa e não troca nada sozinho: as notas já emitidas só se resolvem pela mesma conta. */
export const ISSUER_KEY_PROBLEMS: ReadonlySet<IssuerErrorCode> = new Set<IssuerErrorCode>(['CHAVE_RECUSADA', 'CHAVE_ILEGIVEL']);

export class IssuerSetupError extends Error {
  constructor(readonly code: IssuerErrorCode, options?: ErrorOptions) {
    super(ISSUER_OPERATOR_MESSAGE[code], options);
    this.name = 'IssuerSetupError';
  }
}

export type IssuerAccountStatus = 'preparando' | 'pronto' | 'falhou';

/** Última leitura da produção no emissor. Modelo fora de `released` está aguardando liberação. */
export interface IssuerProductionReading {
  released: string[];
  /** Itens que o emissor disse que faltam (nomes do contrato dele), sem repetir. */
  missing: string[];
}

export interface IssuerAccount extends IssuerScope {
  slug: string;
  connectionId: string;
  status: IssuerAccountStatus;
  attempts: number;
  nextAttemptAt: Date;
  lastErrorCode: IssuerErrorCode | null;
  /** Id da conta no emissor. */
  accountId: string | null;
  /** A chave recebida na criação, cifrada, até a conexão ficar pronta. */
  firstKeyEnvelope: EncryptedCredentialEnvelope | null;
  noticeBaseUrl: string | null;
  noticeAttemptedAt: Date | null;
  noticeSecretEnvelope: EncryptedCredentialEnvelope | null;
  production: IssuerProductionReading | null;
  productionCheckedAt: Date | null;
  /** Última conferência da chave, com ou sem resposta do emissor. */
  keyCheckedAt: Date | null;
  /** Próxima conferência. Vazio: nunca conferida. */
  nextCheckAt: Date | null;
  /** Última tentativa de ler a produção, com ou sem resposta. */
  productionTriedAt: Date | null;
  /** Com que cofre (par de segredos do servidor) a chave foi aberta pela última vez. */
  vaultVersion: string | null;
  /** Último alerta de empresa sem emissor há mais de 1 hora. */
  waitingAlertAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type IssuerAccountPatch = Partial<Omit<IssuerAccount, 'tenantId' | 'companyId' | 'slug' | 'connectionId' | 'createdAt' | 'updatedAt'>>;

export interface IssuerConnectionState {
  id: string;
  managed: boolean;
  status: IntegrationConnectionStatus;
  envelope: EncryptedCredentialEnvelope;
  updatedAt: Date;
}

export interface IssuerCompanyState {
  companyName: string;
  companyCreatedAt: Date;
  account: IssuerAccount | null;
  /** Conexão com o emissor, em QUALQUER situação: ligada pelo DZ23 (`managed`) ou feita pela pessoa. */
  connection: IssuerConnectionState | null;
  headOffice: { cnpj: string; uf: string | null; cityIbge: string | null } | null;
}

/* ------------------------------------------------------------------------------------------------ o que a tela lê */

export const ISSUER_SETUP_STATES = ['pronto', 'preparando', 'demorando', 'falhou', 'atencao', 'desligado'] as const;

export interface IssuerSetupView {
  status: (typeof ISSUER_SETUP_STATES)[number];
  /** Só em `atencao`: de quem é a conexão que parou. `propria`: a pessoa confere em Integrações. `dz23`: é com o suporte. */
  attention: 'propria' | 'dz23' | null;
  production: {
    /**
     * `liberada`: ao menos um tipo de nota. `falta`: o emissor apontou itens. `aguardando_liberacao`: o emissor respondeu que ainda não. `nao_conferida`: sem
     * resposta que ainda valha (nunca lida, ou lida há mais de 24 h), e então nada se afirma sobre a emissão valendo.
     */
    status: 'liberada' | 'falta' | 'aguardando_liberacao' | 'nao_conferida';
    /** Hora da última resposta do emissor, mesmo vencida. */
    checkedAt: string | null;
    released: string[];
    /** Textos prontos para a pessoa. */
    missing: string[];
  };
}

/** Item da conferência do emissor → texto simples. Item novo ou interno do emissor não aparece: fica "aguardando liberação". */
const MISSING_TEXT: Readonly<Record<string, string>> = Object.freeze({
  certificado: 'certificado digital A1 válido desta empresa',
  credenciamento: 'credenciamento da empresa na Secretaria da Fazenda',
  csc: 'código de segurança da NFC-e (CSC)',
  serie: 'numeração das notas',
  cadastro_municipal: 'cadastro da empresa na prefeitura',
  credencial_municipal: 'acesso da empresa na prefeitura',
});

const READING_VALID_MS = 24 * 60 * 60_000;
/** Passado isso sem emissor, quem opera é avisado e a tela deixa de prometer "poucos minutos". */
export const ISSUER_WAIT_LIMIT_MS = 60 * 60_000;

/** Desde quando a empresa está sem emissor; `null` se tem. Conta pronta cuja conexão saiu espera desde a última mudança. */
export function issuerWaitingSince({ account, connection, companyCreatedAt }: Pick<IssuerCompanyState, 'account' | 'connection' | 'companyCreatedAt'>): Date | null {
  if (connection) return null;
  if (!account) return companyCreatedAt;
  return account.status === 'pronto' ? account.updatedAt : account.createdAt;
}

export function issuerSetupView(state: Pick<IssuerCompanyState, 'account' | 'connection' | 'companyCreatedAt'>, options: { enabled: boolean; now: Date }): IssuerSetupView {
  const { account, connection } = state;
  // Conexão gravada ou testada depois da última conferência: o problema anterior já não diz nada sobre ela.
  const keyProblem = account?.lastErrorCode != null && ISSUER_KEY_PROBLEMS.has(account.lastErrorCode)
    && connection !== null && (account.keyCheckedAt === null || connection.updatedAt.getTime() <= account.keyCheckedAt.getTime());
  const attention = connection !== null && (connection.status !== 'connected' || keyProblem);
  const since = issuerWaitingSince(state);
  const late = since !== null && options.now.getTime() - since.getTime() >= ISSUER_WAIT_LIMIT_MS;
  const status = !options.enabled ? 'desligado' : attention ? 'atencao' : connection ? 'pronto' : account?.status === 'falhou' ? 'falhou' : late ? 'demorando' : 'preparando';
  const fresh = status === 'pronto' && account?.production && account.productionCheckedAt
    && options.now.getTime() - account.productionCheckedAt.getTime() <= READING_VALID_MS ? account.production : null;
  const released = fresh ? [...fresh.released] : [];
  const missing = (fresh?.missing ?? []).map((item) => MISSING_TEXT[item]).filter((item): item is string => item !== undefined);
  return {
    status,
    attention: status !== 'atencao' ? null : connection!.managed ? 'dz23' : 'propria',
    production: {
      status: !fresh ? 'nao_conferida' : released.length > 0 ? 'liberada' : missing.length > 0 ? 'falta' : 'aguardando_liberacao',
      checkedAt: connection ? account?.productionCheckedAt?.toISOString() ?? null : null, released, missing,
    },
  };
}
