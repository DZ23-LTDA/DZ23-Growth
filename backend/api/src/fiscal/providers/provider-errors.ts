/**
 * F4-D1: erros da porta de provedor fiscal. Todo erro diz se o pedido PODE ter chegado ao provedor
 * (`mayHaveReachedProvider`), pela mesma regra de `NOT_ISSUED_CODES` de `fiscal-focus.service.ts`:
 * só é "não chegou" quando o provedor respondeu recusando ou quando a conexão nem abriu. Timeout,
 * conexão caída depois de conectar e resposta grande demais (o provedor recebeu e respondeu) podem ter
 * emitido: quem chama marca `situacao_incerta` e reconsulta antes de qualquer reenvio.
 *
 * `mayHaveReachedProvider` é fixo por código (quem cria o erro não consegue "desligar" a incerteza).
 * Mensagens em pt-BR com a próxima ação; nunca carregam token, senha, certificado nem corpo do provedor.
 */

export const FISCAL_PROVIDER_ERROR_CODES = [
  'FISCAL_PROVIDER_NOT_CONNECTED',
  'FISCAL_PROVIDER_CREDENTIAL_REJECTED',
  'FISCAL_PROVIDER_UNREACHABLE',
  'FISCAL_PROVIDER_CONNECTION_LOST',
  'FISCAL_PROVIDER_TIMEOUT',
  'FISCAL_PROVIDER_REJECTED',
  'FISCAL_PROVIDER_RESPONSE_TOO_LARGE',
  'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE',
] as const;

/**
 * JUNCAO-R27-W1: a NFS-e da prefeitura não sai pelo `open_notas_br` (pedido ONB-R27-18). A pessoa lê isto na prévia, antes de confirmar, e na
 * recusa da emissão.
 */
export const NFSE_MUNICIPAL_SEM_EMISSOR = 'A NFS-e municipal ainda não tem emissor no open_notas_br: por ele só sai a NFS-e do padrão nacional. Nada foi enviado. '
  + 'O que fazer: se a sua cidade usa o padrão nacional, escolha "NFS-e Nacional"; se não usa, emita no site da prefeitura. Se a empresa tem conta na Focus NFe, o suporte do DZ23 pode ligá-la para a NFS-e.';

export type FiscalProviderErrorCode = (typeof FISCAL_PROVIDER_ERROR_CODES)[number];

interface ErrorDefinition {
  statusCode: number;
  mayHaveReachedProvider: boolean;
  message: string;
}

const DEFINITIONS: Readonly<Record<FiscalProviderErrorCode, ErrorDefinition>> = Object.freeze({
  FISCAL_PROVIDER_NOT_CONNECTED: {
    statusCode: 409,
    mayHaveReachedProvider: false,
    message: 'A emissão de notas está pronta, aguardando credencial do provedor fiscal. Conecte o provedor em Configurações > Configurações fiscais.',
  },
  FISCAL_PROVIDER_CREDENTIAL_REJECTED: {
    statusCode: 502,
    mayHaveReachedProvider: false,
    message: 'O provedor fiscal recusou a credencial da empresa. Nenhuma nota foi enviada; confira o token em Configurações > Configurações fiscais.',
  },
  FISCAL_PROVIDER_UNREACHABLE: {
    statusCode: 503,
    mayHaveReachedProvider: false,
    message: 'Não foi possível conectar ao provedor fiscal. O pedido não saiu do DZ23; tente de novo em alguns minutos.',
  },
  FISCAL_PROVIDER_CONNECTION_LOST: {
    statusCode: 502,
    mayHaveReachedProvider: true,
    message: 'A conexão com o provedor fiscal caiu depois do envio e a nota pode ter sido recebida. O DZ23 vai consultar a situação antes de qualquer reenvio.',
  },
  FISCAL_PROVIDER_TIMEOUT: {
    statusCode: 504,
    mayHaveReachedProvider: true,
    message: 'O provedor fiscal não respondeu a tempo e a nota pode ter sido recebida. O DZ23 vai consultar a situação antes de qualquer reenvio.',
  },
  FISCAL_PROVIDER_REJECTED: {
    statusCode: 422,
    mayHaveReachedProvider: false,
    message: 'O provedor fiscal recusou o pedido. Confira os dados indicados e tente de novo.',
  },
  FISCAL_PROVIDER_RESPONSE_TOO_LARGE: {
    statusCode: 502,
    mayHaveReachedProvider: true,
    message: 'O provedor fiscal devolveu uma resposta maior que o limite seguro. O DZ23 vai consultar a situação da nota antes de qualquer reenvio; se repetir, avise o suporte.',
  },
  FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE: {
    statusCode: 409,
    mayHaveReachedProvider: false,
    message: 'O provedor fiscal conectado não oferece esta operação para este modelo de nota. Nada foi enviado; veja as opções em Configurações > Configurações fiscais.',
  },
});

/** Regra de NOT_ISSUED_CODES: `false` só quando é certo que o pedido não chegou ao provedor. */
export function mayHaveReachedProvider(code: FiscalProviderErrorCode): boolean {
  return DEFINITIONS[code].mayHaveReachedProvider;
}

export class ProviderError extends Error {
  readonly code: FiscalProviderErrorCode;
  readonly statusCode: number;
  readonly mayHaveReachedProvider: boolean;

  constructor(code: FiscalProviderErrorCode, options: { message?: string; cause?: unknown } = {}) {
    const definition = DEFINITIONS[code];
    super(options.message ?? definition.message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ProviderError';
    this.code = code;
    this.statusCode = definition.statusCode;
    this.mayHaveReachedProvider = definition.mayHaveReachedProvider;
  }

  /** Forma segura para resposta/auditoria: sem pilha nem causa. */
  toJSON(): { code: FiscalProviderErrorCode; message: string; mayHaveReachedProvider: boolean } {
    return { code: this.code, message: this.message, mayHaveReachedProvider: this.mayHaveReachedProvider };
  }
}

export function isProviderError(value: unknown): value is ProviderError {
  return value instanceof ProviderError;
}
