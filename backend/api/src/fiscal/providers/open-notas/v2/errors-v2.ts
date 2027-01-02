/**
 * F4-D3b (DEC-69): erros estáveis do contrato v2 do `open_notas_br` (ONB-080, `application/problem+json` com `codigo`,
 * `status`, `titulo`, `mensagem`, `proxima_acao`, `retryable`, `origem`, `pode_ter_sido_processada` e `detalhes`).
 *
 * R27-B0: o contrato publicado chama os campos de `title` e `detail`, e a recusa de FORMATO (corpo fora do esquema) vem sem `codigo`, com
 * `detail` em lista de campos: é `PEDIDO_INVALIDO` (nada foi processado), nunca situação incerta (R-27-22).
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
  /** O código já diz que nada ficou na autoridade (só existe antes do envio, ou é a recusa dela): mesmo com HTTP 5xx, não é incerteza. */
  neverSent?: true;
}

const unavailable = (http: number, message: string): OpenNotasV2ErrorDefinition => ({
  http, retryable: false, handling: { kind: 'error', port: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE' }, message, neverSent: true,
});
const busy = (http: number, message: string): OpenNotasV2ErrorDefinition => ({
  http, retryable: true, handling: { kind: 'error', port: 'FISCAL_PROVIDER_UNREACHABLE' }, message, neverSent: true,
});
const rejected = (http: number, message: string, retryable = false): OpenNotasV2ErrorDefinition => ({
  http, retryable, handling: { kind: 'error', port: 'FISCAL_PROVIDER_REJECTED' }, message,
});

/**
 * Catálogo do contrato (ONB-080) + os códigos que o próprio DZ23 usa antes de enviar (`PEDIDO_INVALIDO`) ou ao ler um
 * aviso sem documento (`AVISO_SEM_DOCUMENTO`). Código fora do catálogo → `FISCAL_PROVIDER_REJECTED` com o texto do
 * provedor (nunca vira autorização).
 */
export const OPEN_NOTAS_V2_ERROR_CATALOG = Object.freeze({
  IDEMPOTENCIA_CONFLITO: rejected(409, 'Já existe documento no emissor fiscal com esta referência e outro conteúdo. Nada foi alterado; confira a nota original antes de emitir de novo.'),
  IDEMPOTENCIA_EM_ANDAMENTO: { http: 409, retryable: true, handling: { kind: 'state', status: 'processando' }, message: 'O emissor fiscal ainda está processando o pedido anterior com esta referência.' },
  IDEMPOTENCIA_CABECALHO_DIVERGENTE: rejected(422, 'O cabeçalho Idempotency-Key diferiu da referência do documento. Nada foi enviado.'),
  TENTATIVA_ANTERIOR_NAO_FINAL: rejected(409, 'A tentativa anterior desta nota ainda não terminou sem nota (pode estar autorizada ou em processamento). Consulte a anterior antes de tentar de novo.'),
  TOTAL_DIVERGENTE: rejected(422, 'Um total do documento difere da soma dos itens. Nada foi enviado à autoridade; recalcule a nota.'),
  TRIBUTO_INCONSISTENTE: rejected(422, 'Um tributo não bate com base × alíquota (NBR 5891). Nada foi enviado à autoridade; recalcule a nota.'),
  REGRA_LEIAUTE: rejected(422, 'O documento fere uma regra do leiaute oficial. Nada foi enviado à autoridade; corrija o dado indicado.'),
  LEIAUTE_INDISPONIVEL_NA_DATA: rejected(422, 'Não há leiaute oficial vigente para a data de emissão desta nota no emissor fiscal.'),
  PEDIDO_INVALIDO: rejected(422, 'O pedido ao emissor fiscal está fora do formato do contrato. Nada foi enviado.'),
  MODELO_SEM_MOTOR: unavailable(501, 'O emissor fiscal ainda não emite este modelo de documento.'),
  TRANSMISSAO_NAO_DISPONIVEL: unavailable(501, 'O emissor fiscal gera este documento, mas ainda não o transmite.'),
  CONTINGENCIA_NAO_SUPORTADA: unavailable(501, 'O emissor fiscal não faz a emissão em contingência.'),
  LIMITADOR_INDISPONIVEL: busy(503, 'O emissor fiscal não conseguiu contar a cota de emissão agora. Nada foi enviado; tente de novo em alguns minutos.'),
  TRILHA_INDISPONIVEL: busy(503, 'O emissor fiscal não conseguiu registrar o uso do certificado agora. Nada foi assinado nem enviado; tente de novo em alguns minutos.'),
  DISTRIBUICAO_EM_ESPERA: busy(429, 'A autoridade mandou esperar antes da próxima leitura das notas recebidas. O DZ23 tenta de novo depois.'),
  ESCOPO_INSUFICIENTE: { http: 403, retryable: false, handling: { kind: 'error', port: 'FISCAL_PROVIDER_CREDENTIAL_REJECTED' }, message: 'A chave do emissor fiscal não tem permissão para esta operação. Nada foi enviado; gere uma chave com emissão e consulta.' },
  CERTIFICADO_AMBIGUO: rejected(409, 'Há mais de um certificado A1 ativo no emissor fiscal. Nada foi enviado; deixe só um ativo em Configurações fiscais.'),
  CERTIFICADO_CADEIA_INVALIDA: rejected(422, 'O certificado A1 no emissor fiscal não é de uma autoridade ICP-Brasil válida. Nada foi enviado; envie outro certificado.'),
  CERTIFICADO_REVOGADO: rejected(422, 'O certificado A1 no emissor fiscal foi revogado. Nada foi enviado; envie um certificado novo.'),
  CNPJ_ALFANUMERICO_NAO_ACEITO: rejected(422, 'O leiaute oficial deste documento ainda não aceita CNPJ com letras. Nada foi enviado.'),
  EVENTO_SEQUENCIA_EM_USO: rejected(409, 'A autoridade já tem um evento com esta sequência e o emissor fiscal não prova que é o deste pedido. O evento não foi registrado por aqui; confira a nota na autoridade.'),
  // A autoridade tem uma nota autorizada com esta chave: só a conferência resolve, e uma emissão nova poderia duplicar a nota.
  AUTORIZACAO_DE_OUTRO_XML: { http: 409, retryable: false, handling: { kind: 'state', status: 'situacao_incerta' }, message: 'A autoridade já tem uma nota autorizada com esta chave, com outro conteúdo. Não emita de novo; confira a nota no portal da autoridade e fale com o suporte.' },
  DOCUMENTO_DE_SIMULACAO: rejected(409, 'Esta nota foi emitida em simulação e a autoridade não a conhece. A operação só existe para nota de homologação ou de produção.'),
  SIMULACAO_FISCAL_DESABILITADA: rejected(403, 'A simulação está desligada no emissor fiscal. Nada foi enviado.'),
  CORPO_GRANDE_DEMAIS: rejected(413, 'A nota passa do tamanho que o emissor fiscal aceita. Nada foi enviado; divida os itens em mais de uma nota.'),
  GERADOR_DE_PDF_OCUPADO: busy(503, 'O emissor fiscal está gerando muitos PDFs agora. A nota não mudou; peça o PDF de novo em alguns segundos.'),
  TAF_AUSENTE: rejected(422, 'Falta o TAF ou o registro estadual do transportador no emissor fiscal.'),
  EVENTO_REVOGADO: rejected(422, 'Este evento foi revogado por nota técnica e não existe mais.'),
  CERTIFICADO_CPF_DIVERGENTE: rejected(422, 'O certificado no emissor fiscal não é o e-CPF do emitente desta nota. Nada foi enviado.'),
  LOTE_DFE_INCONSISTENTE: rejected(422, 'A autoridade devolveu um lote de notas recebidas incompleto. Repetir agora traz o mesmo lote; fale com o suporte.'),
  NFSE_CINDOP_INVALIDO: rejected(422, 'O indicador de operação (cIndOp) do serviço não existe ou não vale na data da nota. Corrija o cadastro do serviço.'),
  EVENTO_NAO_ENCONTRADO: rejected(404, 'O evento não foi localizado no emissor fiscal.'),
  NUMERO_EM_USO: rejected(409, 'Este número já foi usado na série no emissor fiscal. Nada foi enviado.'),
  MANIFESTACAO_RECUSADA: rejected(422, 'A autoridade recusou a manifestação desta nota.'),
  RECEBIDO_SEM_XML_COMPLETO: rejected(409, 'O XML completo desta nota recebida ainda não foi distribuído. Dê ciência da operação e tente de novo depois.'),
  DOCUMENTO_RECEBIDO_NAO_ENCONTRADO: rejected(404, 'A nota recebida não está na distribuição desta empresa no emissor fiscal.'),
  AUTORIZADOR_RECUSOU: { ...rejected(502, 'A autoridade respondeu e recusou o pedido.'), neverSent: true },
  CAPACIDADE_INDISPONIVEL: { http: 409, retryable: false, handling: { kind: 'error', port: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE' }, message: 'O emissor fiscal ainda não faz esta operação para este modelo.' },
  EVENTO_INEXISTENTE_NO_MODELO: rejected(422, 'Este evento não existe para este modelo de documento (manual oficial do modelo).'),
  EVENTO_FORA_DO_PRAZO: rejected(409, 'O prazo oficial para este evento já passou.'),
  EVENTO_NAO_PERMITIDO_NO_ESTADO: rejected(409, 'Este evento não é permitido na situação atual do documento.'),
  DOCUMENTO_SEM_XML_AUTORIZADO: rejected(409, 'O documento não tem XML autorizado (só autorizado, cancelado, encerrado ou em contingência).'),
  DOCUMENTO_NAO_ENCONTRADO: rejected(404, 'O documento não foi localizado no emissor fiscal com esta referência.'),
  CERTIFICADO_AUSENTE: rejected(422, 'O emissor fiscal não tem certificado A1 desta empresa. Envie o certificado em Configurações fiscais.'),
  CERTIFICADO_VENCIDO: rejected(422, 'O certificado A1 da empresa no emissor fiscal está vencido. Envie o certificado novo em Configurações fiscais.'),
  CERTIFICADO_CNPJ_BASE_DIVERGENTE: rejected(422, 'O certificado A1 no emissor fiscal é de outra raiz de CNPJ (regra 213 do MOC 7.0). Nada foi enviado; envie o certificado desta empresa.'),
  CSC_AUSENTE: rejected(422, 'Falta o CSC da NFC-e desta UF no emissor fiscal. Cadastre o CSC em Configurações fiscais.'),
  RNTRC_AUSENTE: rejected(422, 'Falta o RNTRC do transportador no emissor fiscal.'),
  CREDENCIAL_MUNICIPAL_AUSENTE: rejected(422, 'Falta a credencial da prefeitura no emissor fiscal.'),
  MUNICIPIO_NAO_ADERENTE: rejected(422, 'O município não aderiu ao Emissor Nacional; a NFS-e precisa ir pelo padrão municipal.'),
  MUNICIPIO_SEM_DRIVER: rejected(422, 'O emissor fiscal ainda não emite NFS-e para este município. Seu município ainda não tem emissão automática.'),
  AMBIENTE_PRODUCAO_NAO_HABILITADO: rejected(403, 'A emissão em produção ainda não foi habilitada para este modelo no emissor fiscal (ato do dono).'),
  AUTORIZADOR_INACESSIVEL: { http: 504, retryable: true, handling: { kind: 'error', port: 'FISCAL_PROVIDER_UNREACHABLE' }, message: 'A autoridade fiscal está fora do ar e o documento não foi transmitido. Tente de novo em alguns minutos.' },
  AUTORIZADOR_TIMEOUT: { http: 504, retryable: true, handling: { kind: 'state', status: 'situacao_incerta' }, message: 'A autoridade não respondeu a tempo e o documento pode ter sido processado. O DZ23 reconsulta antes de qualquer reenvio.' },
  COTA_EXCEDIDA: { http: 429, retryable: true, handling: { kind: 'error', port: 'FISCAL_PROVIDER_UNREACHABLE' }, message: 'A cota do emissor fiscal acabou por agora. Nada foi enviado; tente de novo em alguns minutos.' },
  AVISO_SEM_DOCUMENTO: rejected(422, 'Este aviso do emissor fiscal não aponta um documento (é aviso da conta); não há nota a reconsultar.'),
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
    const base = definition?.message ?? 'O emissor fiscal recusou o pedido.';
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

/** 422 de formato do contrato: `detail` é a lista de campos (`loc`, `msg`, `type`) e não há `codigo`. */
function formatProblem(body: Record<string, unknown>, httpStatus: unknown): OpenNotasV2Problem | null {
  if (body.codigo !== undefined || httpStatus !== 422 || !Array.isArray(body.detail)) return null;
  const details = body.detail.flatMap((item): OpenNotasV2ErrorDetail[] => {
    if (!item || typeof item !== 'object') return [];
    const { loc, msg } = item as { loc?: unknown; msg?: unknown };
    const field = Array.isArray(loc) ? loc.filter((part) => part !== 'body').join('.') : '';
    return [{ campo: field.slice(0, 200), problema: typeof msg === 'string' ? msg.slice(0, 200) : 'fora do formato do contrato' }];
  });
  const summary = details.slice(0, 3).map((item) => `${String(item.campo)} (${String(item.problema)})`).join('; ');
  return {
    code: 'PEDIDO_INVALIDO', message: `campos fora do formato do emissor: ${summary}${details.length > 3 ? ` e mais ${details.length - 3}` : ''}`.slice(0, MAX_MESSAGE), retryable: false,
    mayHaveBeenProcessed: false, processedDeclared: false, details,
  };
}

/** Lê o problema do contrato; corpo sem `codigo` (fora a recusa de formato) → null (o chamador decide pelo HTTP). */
export function readOpenNotasV2Problem(body: Record<string, unknown> | null, httpStatus?: number): OpenNotasV2Problem | null {
  if (!body) return null;
  const format = formatProblem(body, httpStatus ?? body.status);
  if (format) return format;
  const code = shortText(body.codigo, 60);
  if (!code || !/^[A-Z][A-Z0-9_]*$/u.test(code)) return null;
  const details = Array.isArray(body.detalhes) ? body.detalhes.map(detailFrom).filter((item): item is OpenNotasV2ErrorDetail => item !== null) : [];
  return {
    code,
    message: [body.mensagem, body.detail, body.titulo, body.title].map((text) => shortText(text, MAX_MESSAGE)).find((text) => text !== null) ?? null,
    retryable: typeof body.retryable === 'boolean' ? body.retryable : null,
    mayHaveBeenProcessed: body.pode_ter_sido_processada === true,
    processedDeclared: typeof body.pode_ter_sido_processada === 'boolean' ? body.pode_ter_sido_processada : null,
    details,
  };
}

/** O pedido com certeza não foi à autoridade: o emissor declarou, ou o código só existe antes do envio. */
export function neverSent(problem: OpenNotasV2Problem): boolean {
  if (problem.mayHaveBeenProcessed) return false;
  const definition: OpenNotasV2ErrorDefinition | undefined = isCatalogCode(problem.code) ? OPEN_NOTAS_V2_ERROR_CATALOG[problem.code] : undefined;
  return problem.processedDeclared === false || definition?.neverSent === true;
}

/**
 * Como tratar o problema: estado (`processando`/`situacao_incerta`) ou erro tipado. FIX-CODEX-O6 (C3): com o HTTP da resposta,
 * um 5xx sem `pode_ter_sido_processada: false` declarado também é `situacao_incerta` (o pedido pode ter saído; reconsultar).
 */
export function handlingFor(problem: OpenNotasV2Problem, httpStatus?: number): OpenNotasV2ErrorHandling {
  if (problem.mayHaveBeenProcessed) return { kind: 'state', status: 'situacao_incerta' };
  if (httpStatus !== undefined && httpStatus >= 500 && !neverSent(problem)) return { kind: 'state', status: 'situacao_incerta' };
  return isCatalogCode(problem.code) ? OPEN_NOTAS_V2_ERROR_CATALOG[problem.code].handling : { kind: 'error', port: 'FISCAL_PROVIDER_REJECTED' };
}

/** A regra (ou o total) que o emissor citou, para a mensagem dizer o que corrigir sem abrir os detalhes. */
function citedRules(problem: OpenNotasV2Problem): string {
  const cited = problem.details.slice(0, 2).map((item) => item.regra ?? item.tag).filter((item): item is string => typeof item === 'string');
  return cited.length > 0 ? ` (${cited.join('; ')})` : '';
}

export function errorFromProblem(problem: OpenNotasV2Problem): OpenNotasV2Error {
  const handling = handlingFor(problem);
  return new OpenNotasV2Error(problem.code, {
    ...(problem.message ? { message: `Motivo informado: ${problem.message}${citedRules(problem)}` } : {}),
    details: problem.details,
    ...(problem.retryable === null ? {} : { retryable: problem.retryable }),
    ...(handling.kind === 'error' ? { port: handling.port } : {}),
  });
}
