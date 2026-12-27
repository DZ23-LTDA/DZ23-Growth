/**
 * F4-D3b (DEC-69): erros estáveis do contrato v2 do `open_notas_br` (ONB-080, `application/problem+json` com `codigo`,
 * `status`, `titulo`, `mensagem`, `proxima_acao`, `retryable`, `origem`, `pode_ter_sido_processada` e `detalhes`).
 *
 * O DZ23 só lê o que o contrato publica: o código vira um `ProviderError` da porta (D1) — que fixa se o pedido pode ter
 * chegado ao provedor — e o código do provedor fica em `providerCode` (com `detalhes`) para a tela explicar o motivo.
 * `pode_ter_sido_processada: true` nunca vira erro: vira `situacao_incerta` (quem chama reconsulta antes de reenviar).
 *
 * Mensagens em pt-BR com a próxima ação; nunca carregam chave de API, token, certificado nem o corpo do pedido.
 */
import { ProviderError, type FiscalProviderErrorCode } from '../../provider-errors.js';

/** O que o DZ23 faz com cada código: erro da porta ou estado da nota (`processando`/`situacao_incerta`). */
export type OpenNotasV2ErrorHandling =
  | { kind: 'error'; port: FiscalProviderErrorCode }
  | { kind: 'state'; status: 'processando' | 'situacao_incerta' };

export interface OpenNotasV2ErrorDefinition {
  http: number;
  retryable: boolean;
  handling: OpenNotasV2ErrorHandling;
  message: string;
}

const rejected = (http: number, message: string, retryable = false): OpenNotasV2ErrorDefinition => ({
  http, retryable, handling: { kind: 'error', port: 'FISCAL_PROVIDER_REJECTED' }, message,
});

/** A pessoa confirmou a produção, mas o emissor ainda não a liberou. Nada saiu: a nota não vale e a venda não muda. */
export const PRODUCTION_NOT_RELEASED = 'A emissão valendo ainda não foi liberada para este tipo de nota. Nada foi enviado e a venda continua salva.';

/**
 * Catálogo do contrato (ONB-080) + os códigos que o próprio DZ23 usa antes de enviar (`PEDIDO_INVALIDO`) ou ao ler um
 * aviso sem documento (`AVISO_SEM_DOCUMENTO`). Código fora do catálogo → `FISCAL_PROVIDER_REJECTED` com o texto do
 * provedor (nunca vira autorização).
 */
export const OPEN_NOTAS_V2_ERROR_CATALOG = Object.freeze({
  IDEMPOTENCIA_CONFLITO: rejected(409, 'Já existe documento no emissor do DZ23 com esta referência e outro conteúdo. Nada foi alterado; confira a nota original antes de emitir de novo.'),
  IDEMPOTENCIA_EM_ANDAMENTO: { http: 409, retryable: true, handling: { kind: 'state', status: 'processando' }, message: 'O emissor do DZ23 ainda está processando o pedido anterior com esta referência.' },
  IDEMPOTENCIA_CABECALHO_DIVERGENTE: rejected(422, 'O cabeçalho Idempotency-Key diferiu da referência do documento. Nada foi enviado.'),
  TENTATIVA_ANTERIOR_NAO_FINAL: rejected(409, 'A tentativa anterior desta nota ainda não terminou sem nota (pode estar autorizada ou em processamento). Consulte a anterior antes de tentar de novo.'),
  TOTAL_DIVERGENTE: rejected(422, 'Um total do documento difere da soma dos itens. Nada foi enviado à autoridade; recalcule a nota.'),
  TRIBUTO_INCONSISTENTE: rejected(422, 'Um tributo não bate com base × alíquota (NBR 5891). Nada foi enviado à autoridade; recalcule a nota.'),
  REGRA_LEIAUTE: rejected(422, 'O documento fere uma regra do leiaute oficial. Nada foi enviado à autoridade; corrija o dado indicado.'),
  LEIAUTE_INDISPONIVEL_NA_DATA: rejected(422, 'Não há leiaute oficial vigente para a data de emissão desta nota no emissor do DZ23.'),
  PEDIDO_INVALIDO: rejected(422, 'O pedido ao emissor fiscal está fora do formato do contrato. Nada foi enviado.'),
  MODELO_SEM_MOTOR: { http: 501, retryable: false, handling: { kind: 'error', port: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE' }, message: 'Este modelo de documento ainda não tem emissor no emissor do DZ23.' },
  CAPACIDADE_INDISPONIVEL: { http: 409, retryable: false, handling: { kind: 'error', port: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE' }, message: 'O emissor do DZ23 ainda não faz esta operação para este modelo.' },
  EVENTO_INEXISTENTE_NO_MODELO: rejected(422, 'Este evento não existe para este modelo de documento (manual oficial do modelo).'),
  EVENTO_FORA_DO_PRAZO: rejected(409, 'O prazo oficial para este evento já passou.'),
  EVENTO_NAO_PERMITIDO_NO_ESTADO: rejected(409, 'Este evento não é permitido na situação atual do documento.'),
  DOCUMENTO_SEM_XML_AUTORIZADO: rejected(409, 'O documento não tem XML autorizado (só autorizado, cancelado, encerrado ou em contingência).'),
  DOCUMENTO_NAO_ENCONTRADO: rejected(404, 'O documento não foi localizado no emissor do DZ23 com esta referência.'),
  CERTIFICADO_AUSENTE: rejected(422, 'O emissor do DZ23 não tem certificado A1 desta empresa. Envie o certificado em Configurações fiscais.'),
  CERTIFICADO_VENCIDO: rejected(422, 'O certificado A1 da empresa no emissor do DZ23 está vencido. Envie o certificado novo em Configurações fiscais.'),
  CERTIFICADO_CNPJ_BASE_DIVERGENTE: rejected(422, 'O certificado A1 no emissor do DZ23 é de outra raiz de CNPJ (regra 213 do MOC 7.0). Nada foi enviado; envie o certificado desta empresa.'),
  CSC_AUSENTE: rejected(422, 'Falta o CSC da NFC-e desta UF no emissor do DZ23. Cadastre o CSC em Configurações fiscais.'),
  RNTRC_AUSENTE: rejected(422, 'Falta o RNTRC do transportador no emissor do DZ23.'),
  CREDENCIAL_MUNICIPAL_AUSENTE: rejected(422, 'Falta a credencial da prefeitura no emissor do DZ23.'),
  MUNICIPIO_NAO_ADERENTE: rejected(422, 'O município não aderiu ao Emissor Nacional; a NFS-e precisa ir pelo padrão municipal.'),
  MUNICIPIO_SEM_DRIVER: rejected(422, 'O emissor do DZ23 ainda não emite NFS-e para este município. Seu município ainda não tem emissão automática.'),
  AMBIENTE_PRODUCAO_NAO_HABILITADO: rejected(403, PRODUCTION_NOT_RELEASED),
  AUTORIZADOR_INACESSIVEL: { http: 504, retryable: true, handling: { kind: 'error', port: 'FISCAL_PROVIDER_UNREACHABLE' }, message: 'A autoridade fiscal está fora do ar e o documento não foi transmitido. Tente de novo em alguns minutos.' },
  AUTORIZADOR_TIMEOUT: { http: 504, retryable: true, handling: { kind: 'state', status: 'situacao_incerta' }, message: 'A autoridade não respondeu a tempo e o documento pode ter sido processado. O DZ23 reconsulta antes de qualquer reenvio.' },
  COTA_EXCEDIDA: { http: 429, retryable: true, handling: { kind: 'error', port: 'FISCAL_PROVIDER_UNREACHABLE' }, message: 'A cota do emissor do DZ23 acabou por agora. Nada foi enviado; tente de novo em alguns minutos.' },
  AVISO_SEM_DOCUMENTO: rejected(422, 'Este aviso do emissor do DZ23 não aponta um documento (é aviso da conta); não há nota a reconsultar.'),
  // F4-FIX-O8 (item 7): do próprio DZ23, antes de enviar (guarda da emissão).
  CERTIFICADO_REMOCAO_PENDENTE: rejected(409, 'A remoção do certificado A1 deste estabelecimento foi pedida e ainda não terminou no emissor fiscal. Nada foi enviado; '
    + 'conclua a remoção em Configurações fiscais (remova de novo) ou envie outro certificado.'),
} satisfies Record<string, OpenNotasV2ErrorDefinition>);

export type OpenNotasV2ErrorCode = keyof typeof OPEN_NOTAS_V2_ERROR_CATALOG;

/** Detalhe de campo/item/tag (ONB-080 `detalhes`); só números e textos curtos do pedido, nunca segredo. */
export type OpenNotasV2ErrorDetail = Readonly<Record<string, string | number | boolean | null>>;

const MAX_MESSAGE = 500;
const MAX_DETAILS = 50;

function isCatalogCode(code: string): code is OpenNotasV2ErrorCode {
  return Object.hasOwn(OPEN_NOTAS_V2_ERROR_CATALOG, code);
}

export class OpenNotasV2Error extends ProviderError {
  /** Código do contrato v2 (ou do DZ23 antes de enviar), texto curto. */
  readonly providerCode: string;
  readonly details: readonly OpenNotasV2ErrorDetail[];
  readonly retryable: boolean;

  constructor(providerCode: string, options: { message?: string; details?: readonly OpenNotasV2ErrorDetail[]; retryable?: boolean; port?: FiscalProviderErrorCode; cause?: unknown } = {}) {
    const definition = isCatalogCode(providerCode) ? OPEN_NOTAS_V2_ERROR_CATALOG[providerCode] : undefined;
    const port = options.port ?? (definition?.handling.kind === 'error' ? definition.handling.port : 'FISCAL_PROVIDER_REJECTED');
    const base = definition?.message ?? 'O emissor do DZ23 recusou o pedido.';
    const message = (options.message ? `${base} ${options.message}` : base).slice(0, MAX_MESSAGE);
    super(port, { message, ...(options.cause === undefined ? {} : { cause: options.cause }) });
    this.name = 'OpenNotasV2Error';
    this.providerCode = providerCode.slice(0, 60);
    this.details = Object.freeze((options.details ?? []).slice(0, MAX_DETAILS).map((item) => Object.freeze({ ...item })));
    this.retryable = options.retryable ?? definition?.retryable ?? false;
  }

  override toJSON(): ReturnType<ProviderError['toJSON']> & { providerCode: string; details: readonly OpenNotasV2ErrorDetail[] } {
    return { ...super.toJSON(), providerCode: this.providerCode, details: this.details };
  }
}

export function isOpenNotasV2Error(value: unknown): value is OpenNotasV2Error {
  return value instanceof OpenNotasV2Error;
}

/** Problema (`problem+json`) lido do corpo, só com os campos do contrato. */
export interface OpenNotasV2Problem {
  code: string;
  message: string | null;
  retryable: boolean | null;
  mayHaveBeenProcessed: boolean;
  /**
   * FIX-CODEX-O6 (C3): `pode_ter_sido_processada` como o contrato publica (ONB-080: booleano). Ausente, nulo ou de outro
   * tipo → `null` ("não declarou"); só `false` declarado diz que o pedido não foi processado.
   */
  processedDeclared: boolean | null;
  details: OpenNotasV2ErrorDetail[];
}

function shortText(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim().slice(0, max) : null;
}

function detailFrom(value: unknown): OpenNotasV2ErrorDetail | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 12)) {
    if (typeof item === 'number' && Number.isFinite(item)) out[key.slice(0, 40)] = item;
    else if (typeof item === 'boolean' || item === null) out[key.slice(0, 40)] = item;
    else if (typeof item === 'string') out[key.slice(0, 40)] = item.slice(0, 200);
  }
  return out;
}

/** Lê o problema do contrato; corpo sem `codigo` → null (o chamador decide pelo HTTP). */
export function readOpenNotasV2Problem(body: Record<string, unknown> | null): OpenNotasV2Problem | null {
  if (!body) return null;
  const code = shortText(body.codigo, 60);
  if (!code || !/^[A-Z][A-Z0-9_]*$/u.test(code)) return null;
  const details = Array.isArray(body.detalhes) ? body.detalhes.map(detailFrom).filter((item): item is OpenNotasV2ErrorDetail => item !== null) : [];
  return {
    code,
    message: shortText(body.mensagem, MAX_MESSAGE) ?? shortText(body.titulo, MAX_MESSAGE),
    retryable: typeof body.retryable === 'boolean' ? body.retryable : null,
    mayHaveBeenProcessed: body.pode_ter_sido_processada === true,
    processedDeclared: typeof body.pode_ter_sido_processada === 'boolean' ? body.pode_ter_sido_processada : null,
    details,
  };
}

/**
 * Como tratar o problema: estado (`processando`/`situacao_incerta`) ou erro tipado. FIX-CODEX-O6 (C3): com o HTTP da resposta,
 * um 5xx sem `pode_ter_sido_processada: false` declarado também é `situacao_incerta` (o pedido pode ter saído; reconsultar).
 */
export function handlingFor(problem: OpenNotasV2Problem, httpStatus?: number): OpenNotasV2ErrorHandling {
  if (problem.mayHaveBeenProcessed) return { kind: 'state', status: 'situacao_incerta' };
  if (httpStatus !== undefined && httpStatus >= 500 && problem.processedDeclared !== false) return { kind: 'state', status: 'situacao_incerta' };
  return isCatalogCode(problem.code) ? OPEN_NOTAS_V2_ERROR_CATALOG[problem.code].handling : { kind: 'error', port: 'FISCAL_PROVIDER_REJECTED' };
}

/**
 * Recusa da emissão. Em produção, `CAPACIDADE_INDISPONIVEL` e `AMBIENTE_PRODUCAO_NAO_HABILITADO` são a produção ainda não liberada: a pessoa lê
 * isso em português simples, sem o texto interno do emissor. O código continua o dele e a recusa continua sendo "não saiu".
 */
export function emissionErrorFromProblem(problem: OpenNotasV2Problem, environment: string): OpenNotasV2Error {
  const notReleased = environment === 'producao' && !problem.mayHaveBeenProcessed
    && (problem.code === 'CAPACIDADE_INDISPONIVEL' || problem.code === 'AMBIENTE_PRODUCAO_NAO_HABILITADO');
  if (!notReleased) return errorFromProblem(problem);
  return new OpenNotasV2Error('AMBIENTE_PRODUCAO_NAO_HABILITADO', { port: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', retryable: false });
}

export function errorFromProblem(problem: OpenNotasV2Problem): OpenNotasV2Error {
  const handling = handlingFor(problem);
  return new OpenNotasV2Error(problem.code, {
    ...(problem.message ? { message: `Motivo informado: ${problem.message}` } : {}),
    details: problem.details,
    ...(problem.retryable === null ? {} : { retryable: problem.retryable }),
    ...(handling.kind === 'error' ? { port: handling.port } : {}),
  });
}
