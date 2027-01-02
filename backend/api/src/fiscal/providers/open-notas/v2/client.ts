/**
 * F4-D3b (DEC-69): adaptador do `open_notas_br` no contrato v2 — o EMISSOR PRINCIPAL de todos os modelos com motor
 * (NF-e, NFC-e, NFS-e municipal e Nacional, CT-e, CT-e OS, CT-e Simplificado, MDF-e, DC-e, NFCom, NFGas), atrás da porta
 * `FiscalProviderClientV2`. O DZ23 só consome a API PÚBLICA do contrato (`planos/open-notas-br-requisitos-dz23.md`,
 * ONB-002 a 091); nada aqui depende de detalhe interno do `open_notas_br`. O adaptador v1 (NFS-e Nacional, API 0.7.0,
 * `/v1/emissoes`) continua ao lado (`open-notas.adapter.ts`) para `OPEN_NOTAS_BR_CONTRACT=1`.
 *
 * Rotas (ONB-003; `{modelo}` em `OPEN_NOTAS_V2_ROUTE`): ver `OPEN_NOTAS_V2_PATHS`.
 *
 * R27-B0 (R-27-20): o corpo que sai e a resposta que entra são os do contrato PUBLICADO pelo emissor (`contrato/`); o envelope do DZ23
 * (tags do leiaute, em centavos) continua por dentro, é conferido como antes e só então vira o corpo público.
 *
 * Regras:
 *  - o pedido leva os tributos já calculados pelo DZ23; antes de enviar, as mesmas conferências da ONB-013 (nada sai com total
 *    divergente ou tributo fora de base × alíquota); dado sem lugar no contrato recusa ou vira aviso, nunca some;
 *  - recusa de formato (422 sem `codigo`) é recusa, não situação incerta: nada foi enviado à autoridade (R-27-22);
 *  - `Idempotency-Key` = `referencia` (ONB-020); tentativa nova depois de rejeição usa referência NOVA com
 *    `substitui_referencia` (ONB-021); situação incerta → reconsulta (`/reconsultar`) antes de qualquer reenvio, e só
 *    depois de a autoridade dizer "não existe" a D4 reenvia com a MESMA referência;
 *  - estado sempre por `mapProviderStatus` (prova por modelo, D1b); rejeição é estado do documento, não erro HTTP;
 *  - `pode_ter_sido_processada: true`, timeout e conexão caída depois de conectar = pode ter emitido;
 *  - simulador só em loopback e só com ambiente `simulacao`; o modo real nunca com `simulacao`;
 *  - a chave de API vem do contexto, vai só no cabeçalho e nunca em corpo, `raw`, erro ou log.
 */
import { createHash } from 'node:crypto';

import { hasEngine, modelHasAccessKey } from '../../../../../../shared/src/fiscal-document-models.js';
import {
  DOCUMENT_KINDS,
  MANIFEST_KINDS,
  isDocumentKind,
  type CanonicalFiscalStatus,
  type DocumentKind,
  type FiscalProviderClientV2,
  type ManifestKind,
  type ModelCapabilities,
  type ProviderCapabilities,
  type ProviderCertificateReceipt,
  type ProviderCertificateUpload,
  type ProviderContext,
  type ProviderDocument,
  type ProviderEventKind,
  type ProviderEventOutcome,
  type ProviderHealth,
  type ReceivedSummary,
} from '../../fiscal-provider.port.js';
import { ProviderError } from '../../provider-errors.js';
import { inspectFiscalXml } from '../../../archive/xml-inspector.js';
import { assertEnvironmentAuthority, authorityFor } from '../../status-mapping.js';
import { UF_IBGE, isDz23FiscalDocument } from '../../translation/dz23-document.js';
import { removeOpenNotasCertificate, uploadOpenNotasCertificate } from '../certificates.js';
import { normalizeOpenNotasBaseUrl, type OpenNotasMode } from '../open-notas.config.js';
import {
  conferenciaOf,
  emitterDocumentOf,
  isOpenNotasV2Reference,
  replacesOf,
  toOpenNotasV2,
} from './envelope.mapper.js';
import { OpenNotasV2Error, errorFromProblem, handlingFor, neverSent, readOpenNotasV2Problem } from './errors-v2.js';
import { OPEN_NOTAS_V2_ROUTE, documentKindFromRoute } from './models/index.js';
import { unitProblems } from './models/spec.js';
import { eventOutcomeFromV2, outcomeFromV2, sanitizeOpenNotasV2, tpAmbMatchesEnvironment, type OpenNotasV2Outcome } from './status-v2.js';
import { EVENTOS_INDISPONIVEIS, NFSE_MUNICIPAL_SEM_MOTOR, NFSE_SEM_CLASSIFICACAO, dadosDoEvento, paraContrato, tipoDoEvento, type AvisoDeContrato, type ConfigFiscalDoEmissor } from './contrato/index.js';
import {
  ambienteDosRecebidos,
  capacidadeDoContrato,
  comProvaDoEvento,
  eventoDoContrato,
  faltaProvaDoEvento,
  idempotenciaDoEvento,
  inutilizacaoDoContrato,
  manifestacaoDoContrato,
  reconsultaEvento,
  serieDoContrato,
  ufDaConfiguracao,
} from './contrato/respostas.js';
import { translateDz23ToOpenNotasV2 } from './translate/index.js';
import { verifyOpenNotasV2Webhook, type OpenNotasV2WebhookNotice } from './webhook-v2.js';

/** Prazo de cada chamada (o mesmo do v1 e da Focus). */
export const OPEN_NOTAS_V2_TIMEOUT_MS = 15_000;
const MAX_JSON_BYTES = 1024 * 1024;
/** A-10: XML autorizado ou do evento até 1 MiB (plano F4, regras globais: o mesmo teto do leitor de XML). */
const MAX_XML_BYTES = 1024 * 1024;
const MAX_PDF_BYTES = 5 * 1024 * 1024;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,100}$/u;

/** Rotas do contrato que este adaptador usa (o teste de contrato confere com a ONB-003). */
export const OPEN_NOTAS_V2_PATHS = Object.freeze([
  'GET /v2/version',
  'GET /v2/capacidades',
  'POST /v2/{modelo}/documentos',
  'GET /v2/{modelo}/documentos/{referencia}',
  'POST /v2/{modelo}/documentos/{referencia}/reconsultar',
  'GET /v2/{modelo}/documentos/{referencia}/xml',
  'GET /v2/{modelo}/documentos/{referencia}/pdf',
  'POST /v2/{modelo}/documentos/{referencia}/eventos',
  'POST /v2/{modelo}/documentos/{referencia}/eventos/{idempotencia}/reconsultar',
  'GET /v2/{modelo}/documentos/{referencia}/eventos',
  'GET /v2/{modelo}/documentos/{referencia}/eventos/{tipo}/{sequencia}/xml',
  'POST /v2/{modelo}/inutilizacoes',
  'GET /v2/{modelo}/series/{serie}',
  'GET /v2/recebidos',
  'POST /v2/recebidos/{chave}/manifestacao',
  'GET /v1/me/config-fiscal',
] as const);

/** Código do evento no leiaute de cada modelo (ONB-041). `null` = depende do modelo ou da escolha (RTC). */
const EVENT_CODES: Readonly<Record<ProviderEventKind, string | null>> = Object.freeze({
  cancelamento: '110111', carta_correcao: '110110', epec: null, encerramento: '110112', inclusao_condutor: '110114',
  inclusao_dfe: '110115', pagamento_operacao: '110116', comprovante_entrega: '110180', cancelamento_comprovante_entrega: '110181',
  informacoes_gtv: '110170', desacordo: '610110', cancelamento_desacordo: '610111', manifestacao: null, rtc: null,
});

/** tpEvento esperado na prova do evento (NFS-e: prova por data de processamento, sem tpEvento conferido). */
export function expectedEventCode(type: DocumentKind, kind: ProviderEventKind): string | null {
  if (type === 'nfse' || type === 'nfse_nacional') return null;
  if (kind === 'epec') return type === 'nfe' ? '110140' : type === 'cte' || type === 'cte_simplificado' ? '110113' : null;
  return EVENT_CODES[kind];
}

const model = (events: ProviderEventKind[], options: Partial<ModelCapabilities> = {}): ModelCapabilities => ({
  events, voidNumbers: { available: false, until: null }, received: false, contingency: [], pdf: true, ...options,
});

/**
 * O que sai por aqui em cada modelo: o que o emissor publica E o DZ23 monta. Evento que existe no leiaute mas não sai fica em
 * `unavailableEvents`, com o motivo para a tela. O que o serviço faz para o tenant vem de `/v2/capacidades` (`loadCapabilities`).
 * Contingência: o emissor não a transmite sozinho (`servicos.contingencia_transmitida: false`), então nenhum modelo a declara.
 * NFS-e municipal: sem motor no contrato v2 (só na `/v1` do emissor), então não aparece aqui.
 */
const CONTRACT_BY_MODEL: Readonly<Partial<Record<DocumentKind, ModelCapabilities>>> = Object.freeze({
  // F4-E4: devolução e complementar com NFref/refNFe (finNFe 1 a 4 no contrato).
  nfe: model(['cancelamento', 'carta_correcao', 'manifestacao'], { voidNumbers: { available: true, until: null }, received: true, finalities: ['devolucao', 'complementar'] }),
  nfce: model(['cancelamento'], { voidNumbers: { available: true, until: null } }),
  nfse_nacional: model(['cancelamento'], { received: true }),
  cte: model(['cancelamento', 'carta_correcao', 'cancelamento_comprovante_entrega'], { received: true }),
  cteos: model(['cancelamento', 'carta_correcao']),
  cte_simplificado: model(['cancelamento', 'carta_correcao', 'cancelamento_comprovante_entrega']),
  mdfe: model(['cancelamento', 'encerramento', 'inclusao_condutor', 'inclusao_dfe']),
  dce: model(['cancelamento']),
  nfcom: model(['cancelamento']),
  nfgas: model(['cancelamento']),
});

/** Estados em que a consulta pergunta à autoridade (`/reconsultar`) — nunca reenvia. */
const RECONSULT_STATES: ReadonlySet<string> = new Set(['recebido', 'processando', 'situacao_incerta', 'em_contingencia', 'cancelamento_pendente']);

export interface OpenNotasV2AdapterOptions {
  mode: Exclude<OpenNotasMode, 'none'>;
  baseUrl: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Só para medir latência, carimbar a saúde e conferir a janela do aviso; nunca decide estado de nota. */
  now?: () => Date;
  /** Segredos do aviso (o atual e, na rotação, o anterior). Sem segredo → o aviso é recusado (o DZ23 reconsulta). */
  webhookSecrets?: readonly string[];
}

type HttpResult = { status: number; bytes: Buffer; headers: Headers };

class ResponseTooLarge extends Error {}

const PRE_SEND_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
]);

function failedBeforeSending(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && PRE_SEND_ERROR_CODES.has(code)) return true;
    const nested = (current as { errors?: unknown }).errors;
    if (Array.isArray(nested) && nested.length > 0 && nested.every((item) => failedBeforeSending(item))) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(bytes: Buffer): Record<string, unknown> | null {
  const parsed = parseAny(bytes);
  return isRecord(parsed) ? parsed : null;
}

function parseAny(bytes: Buffer): unknown {
  if (bytes.length === 0) return null;
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    return null;
  }
}

/** Lista em JSON (o contrato devolve arranjo puro nos eventos e na configuração fiscal). */
function parseList(bytes: Buffer): Array<Record<string, unknown>> {
  const parsed = parseAny(bytes);
  return Array.isArray(parsed) ? parsed.filter(isRecord) : [];
}

const UF_BY_CODE: ReadonlyMap<string, string> = new Map(Object.entries(UF_IBGE).map(([uf, code]) => [code, uf]));

/** Dado do DZ23 sem lugar no emissor: vai no resultado e fica guardado com a resposta da nota. */
function withNotices(outcome: OpenNotasV2Outcome, notices: readonly AvisoDeContrato[]): OpenNotasV2Outcome {
  if (notices.length === 0) return outcome;
  return {
    ...outcome, raw: { ...outcome.raw, avisos_dz23: notices.map((item) => ({ ...item })) },
    warnings: [...outcome.warnings, ...notices.map((item) => ({ code: 'DADO_SEM_LUGAR_NO_EMISSOR' as const, tag: item.campo, message: `${item.campo}: ${item.motivo}.` }))],
  };
}

function shortHash(...parts: string[]): string {
  return createHash('sha256').update(parts.join('\u0000'), 'utf8').digest('hex').slice(0, 32);
}

/** ONB-T29: `transportador.rntrcConfigurado` é um mapa CNPJ → booleano; só `true` do CNPJ do estabelecimento vale. */
function carrierRntrcDeclared(json: unknown, emitterCnpj: string): boolean {
  const carrier = isRecord(json) && isRecord(json.transportador) ? json.transportador : null;
  const declared = carrier && isRecord(carrier.rntrcConfigurado) ? carrier.rntrcConfigurado : null;
  return declared !== null && declared[emitterCnpj.toUpperCase()] === true;
}

/** RNTRC do cadastro do estabelecimento no DZ23, quando o roteador o põe na credencial da chamada. */
function carrierRntrcOf(ctx: ProviderContext): string | undefined {
  const rntrc = ctx.credential.registrations?.rntrc;
  return typeof rntrc === 'string' && /^\d{8}$/u.test(rntrc) ? rntrc : undefined;
}

function capabilityUnavailable(what: string): ProviderError {
  return new ProviderError('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', { message: `O emissor fiscal não oferece ${what}. Nada foi enviado.` });
}

export interface OpenNotasV2LiveCapabilities {
  capabilities: ProviderCapabilities;
  /** Modelos que o serviço lista com `motor: false` (ONB-210). */
  withoutEngine: string[];
  /**
   * F4-M9 (ONB-181): papéis da DC-e em que o tenant está credenciado, como o serviço escreveu no item `dce` (`papeis`); `null`
   * quando o item não traz a lista (o serviço não informou). Quem traduz para o papel do DZ23 é a porta da DC-e.
   */
  dceRoles: string[] | null;
  /**
   * F4-FIX-O15 (R-F4-31, pedido ONB-T29) e R27-B0: há RNTRC para o CT-e e o MDF-e deste estabelecimento — o serviço declara tê-lo
   * (`transportador.rntrcConfigurado[<CNPJ>] === true`, pedido ainda em aberto) ou o cadastro do DZ23 o traz na credencial da
   * chamada (o contrato publicado o recebe no pedido). Só sim/não: o número nunca vem.
   */
  carrierRntrcConfigured: boolean;
  /** R27 (ONB-R27-12): dia desde o qual o serviço aceita a NF-e sem PIS e COFINS; `null` = não declarou. */
  nfeSemPisCofinsDesde: string | null;
  /** O serviço emite a NFS-e nacional com o conteúdo fiscal do pedido (serviço, ISS, retenções e IBS/CBS); `false` = não declarou. */
  nfseComConteudoFiscal: boolean;
}

/** `conteudo_fiscal.pis_cofins_opcional` do item `nfe`. Fora do formato = não declarado. */
function nfeSemPisCofinsDesde(items: readonly unknown[]): string | null {
  const nfe = items.find((item) => isRecord(item) && item.modelo === OPEN_NOTAS_V2_ROUTE.nfe) as { conteudo_fiscal?: { pis_cofins_opcional?: { disponivel?: unknown; desde?: unknown } } | null } | undefined;
  const declared = nfe?.conteudo_fiscal?.pis_cofins_opcional;
  return declared?.disponivel === true && typeof declared.desde === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(declared.desde) ? declared.desde : null;
}

/** `conteudo_fiscal.conteudo_fiscal_no_pedido` do item `nfse-nacional`. Fora do formato = não declarado. */
function nfseComConteudoFiscal(items: readonly unknown[]): boolean {
  const nfse = items.find((item) => isRecord(item) && item.modelo === OPEN_NOTAS_V2_ROUTE.nfse_nacional) as { conteudo_fiscal?: { conteudo_fiscal_no_pedido?: { disponivel?: unknown } } | null } | undefined;
  return nfse?.conteudo_fiscal?.conteudo_fiscal_no_pedido?.disponivel === true;
}

/** O emissor não conhece a tentativa que este pedido substituiria? Só com a recusa exata dele para a MESMA referência; na dúvida, não. */
function previousAttemptUnknown(response: { status: number; bytes: Buffer }, previous: string): boolean {
  if (response.status !== 422) return false;
  const problem = readOpenNotasV2Problem(parseJson(response.bytes));
  return problem?.code === 'PEDIDO_INVALIDO' && !problem.mayHaveBeenProcessed && JSON.stringify(parseJson(response.bytes)).includes(`substitui_referencia ${previous} não existe`);
}

export class OpenNotasV2Adapter implements FiscalProviderClientV2 {
  readonly id = 'open_notas_br' as const;
  readonly contract = 2 as const;
  private readonly mode: Exclude<OpenNotasMode, 'none'>;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly webhookSecrets: readonly string[];

  constructor(options: OpenNotasV2AdapterOptions) {
    if (options.mode !== 'simulador' && options.mode !== 'real') throw new Error('OPEN_NOTAS_BR_MODE_INVALID');
    this.mode = options.mode;
    this.baseUrl = normalizeOpenNotasBaseUrl(options.baseUrl, options.mode === 'simulador' ? 'loopback' : 'private_or_tls');
    this.timeoutMs = options.timeoutMs ?? OPEN_NOTAS_V2_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date());
    this.webhookSecrets = Object.freeze([...(options.webhookSecrets ?? [])]);
  }

  capabilities(): ProviderCapabilities {
    const byModel: Partial<Record<DocumentKind, ModelCapabilities>> = {};
    for (const type of DOCUMENT_KINDS) {
      const item = CONTRACT_BY_MODEL[type];
      if (!item) continue;
      const unavailable = EVENTOS_INDISPONIVEIS[type];
      byModel[type] = { ...item, events: [...item.events], voidNumbers: { ...item.voidNumbers }, contingency: [...item.contingency],
        ...(item.finalities ? { finalities: [...item.finalities] } : {}), ...(unavailable ? { unavailableEvents: { ...unavailable } } : {}) };
    }
    return {
      documentTypes: DOCUMENT_KINDS.filter((type) => byModel[type] !== undefined),
      cancel: true,
      correctionLetter: true,
      voidNumbers: true,
      manifest: true,
      receivedDistribution: true,
      contingency: 'nenhuma',
      webhook: this.webhookSecrets.length > 0,
      byModel,
    };
  }

  /** `GET /v2/capacidades`: o que o serviço faz para este tenant (por modelo), e os modelos sem motor. */
  async loadCapabilities(ctx: ProviderContext): Promise<OpenNotasV2LiveCapabilities> {
    this.guardContext(ctx, null);
    const response = await this.request(ctx, 'GET', '/v2/capacidades', {});
    const json = parseJson(response.bytes);
    this.throwForProblem(response, json, 'leitura das capacidades');
    const items = Array.isArray(json?.modelos) ? json.modelos.filter(isRecord) : [];
    const byModel: Partial<Record<DocumentKind, ModelCapabilities>> = {};
    const documentTypes: DocumentKind[] = [];
    const withoutEngine: string[] = [];
    let dceRoles: string[] | null = null;
    for (const item of items) {
      const route = typeof item.modelo === 'string' ? item.modelo : '';
      if (item.motor_v2 !== true) {
        if (route) withoutEngine.push(route);
        continue;
      }
      const type = documentKindFromRoute(route);
      const contract = type ? CONTRACT_BY_MODEL[type] : undefined;
      if (!type || !contract) continue;
      documentTypes.push(type);
      if (type === 'dce' && Array.isArray(item.papeis)) dceRoles = item.papeis.filter((role): role is string => typeof role === 'string');
      byModel[type] = capacidadeDoContrato(item, contract);
    }
    const all = Object.values(byModel);
    return {
      capabilities: {
        documentTypes,
        cancel: all.some((item) => item.events.includes('cancelamento')),
        correctionLetter: all.some((item) => item.events.includes('carta_correcao')),
        voidNumbers: all.some((item) => item.voidNumbers.available),
        manifest: byModel.nfe?.events.includes('manifestacao') ?? false,
        receivedDistribution: all.some((item) => item.received),
        contingency: 'nenhuma',
        webhook: this.webhookSecrets.length > 0,
        byModel,
      },
      withoutEngine,
      dceRoles,
      nfeSemPisCofinsDesde: nfeSemPisCofinsDesde(items),
      nfseComConteudoFiscal: nfseComConteudoFiscal(items),
      // R27-B0: o emissor recebe o RNTRC no pedido; o do cadastro do estabelecimento no DZ23 (na credencial da chamada) basta.
      carrierRntrcConfigured: carrierRntrcDeclared(json, ctx.emitterCnpj) || carrierRntrcOf(ctx) !== undefined,
    };
  }

  async issue(
    ctx: ProviderContext,
    req: { type: DocumentKind; reference: string; document: ProviderDocument; replacesReference?: string | null },
  ): Promise<OpenNotasV2Outcome> {
    this.guardContext(ctx, req.type);
    const reference = this.checkedReference(req.reference);
    // NF-e, NFC-e e NFS-e chegam no documento interno do DZ23 (compositor da C5): traduzidos aqui para o envelope v2,
    // antes de qualquer conferência (o que falta recusa com `FiscalTranslationError`, nada sai). O mesmo documento guardado
    // dá o mesmo corpo no reenvio com a mesma referência (tradução pura).
    const document = isDz23FiscalDocument(req.document)
      ? translateDz23ToOpenNotasV2(req.document, req.type, { semPisCofins: await this.acceptsWithoutPisCofins(ctx, req.type, req.document) }) as unknown as ProviderDocument
      : req.document;
    const emitter = emitterDocumentOf(document);
    if (emitter !== null && emitter !== ctx.emitterCnpj.toUpperCase()) {
      throw new OpenNotasV2Error('PEDIDO_INVALIDO', { message: 'O emitente do documento é outro CNPJ, diferente da empresa desta conexão. Nada foi enviado.' });
    }
    // F4-D5 (PEND-51): a tentativa substituída vem da D4 em `replacesReference`; o campo do documento continua aceito, mas
    // os dois juntos e diferentes é pedido incoerente (nada sai).
    const fromDocument = replacesOf(document);
    const fromRequest = req.replacesReference ?? null;
    if (fromRequest !== null && fromDocument !== null && fromRequest !== fromDocument) {
      throw new OpenNotasV2Error('PEDIDO_INVALIDO', { message: 'A tentativa substituída veio diferente no pedido e no documento. Nada foi enviado.' });
    }
    if (req.type === 'nfse_nacional' && !nfseComConteudoFiscal(await this.declaredModels(ctx))) {
      throw new OpenNotasV2Error('CAPACIDADE_INDISPONIVEL', { message: `Nada foi enviado: ${NFSE_SEM_CLASSIFICACAO}.` });
    }
    const envelope = toOpenNotasV2(document, req.type, { reference, replaces: fromRequest ?? fromDocument, environment: ctx.environment });
    const { corpo, avisos } = paraContrato(envelope, req.type, {
      rntrc: carrierRntrcOf(ctx), ...(req.type === 'nfse_nacional' ? { configFiscal: await this.fiscalConfig(ctx) } : {}),
    });
    const expected = conferenciaOf(document);
    const path = `/v2/${OPEN_NOTAS_V2_ROUTE[req.type]}/documentos`;
    let response = await this.request(ctx, 'POST', path, { body: corpo, idempotencyKey: reference });
    // JUNCAO-R27-W1: a tentativa anterior pode nunca ter sido registrada no emissor (recusada pelo DZ23 antes de sair, ou por ele antes do
    // registro). Aí não há o que substituir: ele recusa sem registrar nada, e a nota corrigida vai de novo, com a mesma referência e sem o vínculo.
    if (corpo.substitui_referencia !== undefined && previousAttemptUnknown(response, String(corpo.substitui_referencia))) {
      const { substitui_referencia: _unknown, ...first } = corpo;
      response = await this.request(ctx, 'POST', path, { body: first, idempotencyKey: reference });
    }
    return withNotices(await this.documentResponse(ctx, req.type, reference, response, 'emissão', expected), avisos);
  }

  async consult(ctx: ProviderContext, req: { type: DocumentKind; reference: string }): Promise<OpenNotasV2Outcome> {
    this.guardContext(ctx, req.type);
    const reference = this.checkedReference(req.reference);
    const path = `/v2/${OPEN_NOTAS_V2_ROUTE[req.type]}/documentos/${reference}`;
    const current = await this.request(ctx, 'GET', path, {});
    const json = parseJson(current.bytes);
    if (current.status === 404) {
      this.throwForProblem(current, json, 'consulta', ['DOCUMENTO_NAO_ENCONTRADO']);
      const problem = readOpenNotasV2Problem(json);
      // A-02: o serviço não tem documento com esta referência (que é também a chave de idempotência do envio) e não diz
      // "pode ter sido processada": o envio nunca chegou lá → `erro_envio` com `nao_localizada` (a D4 libera a tentativa
      // nova). Qualquer dúvida no problema mantém a incerteza. FIX-CODEX-O6 (C3): só com `pode_ter_sido_processada: false`
      // DECLARADO (booleano, ONB-080); ausente, nulo ou de outro tipo não prova nada.
      if (problem?.code === 'DOCUMENTO_NAO_ENCONTRADO' && problem.processedDeclared === false) {
        return {
          ...outcomeFromV2(ctx, req.type, json ?? {}, 404, { forced: 'erro_envio', providerStatus: 'nao_localizada' }),
          rejection: { code: 'nao_localizada', message: 'O emissor fiscal não tem documento com esta referência: o envio não chegou. A nota pode ser emitida de novo (tentativa nova).' },
        };
      }
      return outcomeFromV2(ctx, req.type, json ?? {}, 404, { forced: 'situacao_incerta', providerStatus: 'nao_localizada' });
    }
    if (current.status !== 200 || !json) return this.documentResponse(ctx, req.type, reference, current, 'consulta');
    if (typeof json.estado !== 'string' || !RECONSULT_STATES.has(json.estado)) return outcomeFromV2(ctx, req.type, await this.withEventProof(ctx, req.type, reference, json), 200, { reference });

    const reconsulted = await this.request(ctx, 'POST', `${path}/reconsultar`, {});
    const after = parseJson(reconsulted.bytes);
    if (reconsulted.status === 200 && after) return outcomeFromV2(ctx, req.type, await this.withEventProof(ctx, req.type, reference, after), 200, { reference });
    // FIX-O2: erro da reconsulta nunca devolve o estado antigo calado; diz o que houve.
    const problem = readOpenNotasV2Problem(after);
    if (reconsulted.status === 401 || reconsulted.status === 403) throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    if (problem && handlingFor(problem).kind === 'error' && problem.code !== 'AUTORIZADOR_INACESSIVEL' && problem.code !== 'COTA_EXCEDIDA') throw errorFromProblem(problem);
    const label = `reconsulta_${problem?.code ?? `http_${reconsulted.status}`}`;
    // Não deu para perguntar à autoridade: a nota segue como estava (nunca "não enviada").
    if (problem?.code === 'AUTORIZADOR_INACESSIVEL' || problem?.code === 'COTA_EXCEDIDA') return outcomeFromV2(ctx, req.type, json, 200, { reference, providerStatus: label });
    return outcomeFromV2(ctx, req.type, json, 200, { forced: 'situacao_incerta', providerStatus: label });
  }

  async cancel(
    ctx: ProviderContext,
    req: { type: DocumentKind; reference: string; justification: string; eventKey?: string },
  ): Promise<ProviderEventOutcome & { documentStatus: CanonicalFiscalStatus }> {
    const justification = typeof req.justification === 'string' ? req.justification.trim() : '';
    if (justification.length < 15 || justification.length > 255) {
      throw new OpenNotasV2Error('PEDIDO_INVALIDO', { message: 'A justificativa do cancelamento tem de ter de 15 a 255 caracteres.' });
    }
    // FIX-O22 (P2): a chave do evento é obrigatória (falha fechada, nada é enviado sem ela): é por ela que a reconsulta casa a recusa
    // da lista com o pedido atual. O fallback antigo (referência + justificativa) saiu — repetia a chave de um pedido recusado.
    if (typeof req.eventKey !== 'string' || req.eventKey.trim() === '') {
      throw new OpenNotasV2Error('PEDIDO_INVALIDO', { message: 'O pedido de cancelamento veio sem a chave do evento; nada foi enviado ao emissor.' });
    }
    const event = await this.registerEvent(ctx, {
      type: req.type,
      reference: req.reference,
      kind: 'cancelamento',
      // FIX-O21 (V1): a chave do evento do pedido (o DZ23 a reconstrói na reconsulta para casar a recusa com o pedido atual).
      idempotencyKey: req.eventKey,
      data: { xJust: justification },
    });
    const after = await this.consult(ctx, { type: req.type, reference: req.reference });
    return { ...event, documentStatus: after.status };
  }

  async correctionLetter(ctx: ProviderContext, req: { reference: string; text: string }): Promise<ProviderEventOutcome> {
    // A porta não diz o modelo na CC-e: aqui é a da NF-e (CT-e usa registerEvent com `carta_correcao`).
    const text = typeof req.text === 'string' ? req.text.trim() : '';
    if (text.length < 15 || text.length > 1000) throw new OpenNotasV2Error('PEDIDO_INVALIDO', { message: 'A correção tem de ter de 15 a 1000 caracteres.' });
    return this.registerEvent(ctx, { type: 'nfe', reference: req.reference, kind: 'carta_correcao', idempotencyKey: `cce-${shortHash(req.reference, text)}`, data: { xCorrecao: text } });
  }

  async voidNumbers(
    ctx: ProviderContext,
    req: { model: '55' | '65'; series: string; from: number; to: number; justification: string; requestKey?: string },
  ): Promise<ProviderEventOutcome> {
    const type: DocumentKind = req.model === '65' ? 'nfce' : 'nfe';
    this.guardContext(ctx, type);
    const justification = req.justification.trim();
    if (!/^\d{1,3}$/u.test(req.series) || !Number.isSafeInteger(req.from) || !Number.isSafeInteger(req.to) || req.from < 1 || req.to < req.from
      || justification.length < 15 || justification.length > 255) {
      throw new OpenNotasV2Error('PEDIDO_INVALIDO', { message: 'Faixa de inutilização inválida (série, números ou justificativa de 15 a 255).' });
    }
    // O contrato exige a UF do emitente: a do estabelecimento (contexto do roteador) ou, sem ela, a da configuração fiscal da empresa no emissor.
    const uf = ctx.emitterUf ?? ufDaConfiguracao(await this.fiscalConfig(ctx), (code) => UF_BY_CODE.get(code));
    if (!uf) throw new OpenNotasV2Error('PEDIDO_INVALIDO', { message: 'O emissor exige a UF do estabelecimento na inutilização e ela não foi informada. Nada foi enviado.' });
    // O mesmo pedido dá a mesma referência (32 posições): repetir nunca inutiliza duas vezes. FIX-R27-W1: o ambiente e o pedido entram nela;
    // só com a faixa, a inutilização da homologação travava a da produção e a recusada nunca mais podia ser pedida (o contrato repete a
    // recusa ou responde 409).
    const referencia = shortHash('inutilizacao', ctx.environment, type, req.series, String(req.from), String(req.to), req.requestKey ?? '');
    const response = await this.request(ctx, 'POST', `/v2/${OPEN_NOTAS_V2_ROUTE[type]}/inutilizacoes`, {
      body: { referencia, ambiente: ctx.environment, uf, serie: Number(req.series), numero_inicial: req.from, numero_final: req.to, justificativa: justification },
      idempotencyKey: referencia,
    });
    const body = parseJson(response.bytes);
    this.throwForProblem(response, body, 'inutilização');
    if (!body) return { status: 'situacao_incerta', raw: {} };
    const json = inutilizacaoDoContrato(body);
    const prova = isRecord(json.prova) ? json.prova : {};
    const protocol = typeof prova.nProt === 'string' && /^\d{15}$/u.test(prova.nProt) ? prova.nProt : undefined;
    // F4-FIX-O8 (item 6): só registrada no ambiente pedido — o `tpAmb` da prova ou, sem ele (o contrato não o traz), o `ambiente` do corpo.
    const sameEnvironment = prova.tpAmb !== undefined ? tpAmbMatchesEnvironment(prova.tpAmb, ctx.environment) : json.ambiente === ctx.environment;
    if (json.estado === 'registrado' && protocol && typeof prova.dhRecbto === 'string' && sameEnvironment) {
      return { status: 'registrado', protocol, registeredAt: prova.dhRecbto, raw: sanitizeOpenNotasV2(json) };
    }
    return eventOutcomeFromV2(type, json, null, ctx.environment, { kind: 'inutilizacao' });
  }

  async downloadXml(
    ctx: ProviderContext,
    req: { type: DocumentKind; reference: string; event?: { kind: string; sequence: number } },
  ): Promise<Uint8Array> {
    this.guardContext(ctx, req.type);
    const reference = this.checkedReference(req.reference);
    let path = `/v2/${OPEN_NOTAS_V2_ROUTE[req.type]}/documentos/${reference}`;
    if (req.event) {
      if (!/^[a-z_]{3,40}$/u.test(req.event.kind) || !Number.isSafeInteger(req.event.sequence) || req.event.sequence < 1) {
        throw new OpenNotasV2Error('PEDIDO_INVALIDO', { message: 'Evento inválido para baixar o XML.' });
      }
      path += `/eventos/${tipoDoEvento(req.event.kind)}/${req.event.sequence}`;
    }
    const response = await this.request(ctx, 'GET', `${path}/xml`, { accept: 'application/xml', maxBytes: MAX_XML_BYTES });
    if (response.status !== 200) this.throwForProblem(response, parseJson(response.bytes), 'download do XML');
    const declared = response.headers.get('x-sha256')?.trim().toLowerCase() ?? '';
    const actual = createHash('sha256').update(response.bytes).digest('hex');
    if (!/^[0-9a-f]{64}$/u.test(declared) || declared !== actual) {
      throw new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST', { message: 'O XML chegou diferente do hash informado pelo emissor fiscal (X-Sha256). Nada foi guardado; o DZ23 baixa de novo.' });
    }
    if (!response.bytes.toString('utf8', 0, 200).trimStart().startsWith('<')) {
      throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: 'O emissor fiscal devolveu um XML ilegível.' });
    }
    return new Uint8Array(response.bytes);
  }

  async downloadPdf(ctx: ProviderContext, req: { type: DocumentKind; reference: string }): Promise<Uint8Array> {
    this.guardContext(ctx, req.type);
    const reference = this.checkedReference(req.reference);
    const response = await this.request(ctx, 'GET', `/v2/${OPEN_NOTAS_V2_ROUTE[req.type]}/documentos/${reference}/pdf`, { accept: 'application/pdf', maxBytes: MAX_PDF_BYTES });
    if (response.status !== 200) this.throwForProblem(response, parseJson(response.bytes), 'download do PDF');
    if (response.bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: 'A representação em PDF não está disponível para este documento no emissor fiscal.' });
    }
    return new Uint8Array(response.bytes);
  }

  async listReceived(ctx: ProviderContext, req: { cnpj: string; cursor: string | null }): Promise<{ items: ReceivedSummary[]; nextCursor: string | null }> {
    this.guardContext(ctx, null);
    const query = new URLSearchParams({ limite: '100', ambiente: ambienteDosRecebidos(ctx.environment) });
    if (req.cursor !== null) {
      if (!/^[A-Za-z0-9._~=-]{1,200}$/u.test(req.cursor)) throw new OpenNotasV2Error('PEDIDO_INVALIDO', { message: 'Cursor de recebidos inválido.' });
      query.set('cursor', req.cursor);
    }
    const response = await this.request(ctx, 'GET', `/v2/recebidos?${query.toString()}`, {});
    const json = parseJson(response.bytes);
    this.throwForProblem(response, json, 'leitura dos recebidos');
    const items = Array.isArray(json?.itens) ? json.itens.filter(isRecord) : [];
    return {
      items: items.flatMap((item): ReceivedSummary[] => {
        const accessKey = typeof item.chave === 'string' ? item.chave : '';
        const issuer = isRecord(item.emitente) ? item.emitente : {};
        if (!accessKey || typeof issuer.documento !== 'string') return [];
        const situation = item.situacao;
        const manifestation = typeof item.manifestacao === 'string' && (MANIFEST_KINDS as readonly string[]).includes(item.manifestacao) ? item.manifestacao as ManifestKind : null;
        return [{
          accessKey,
          issuerCnpj: issuer.documento,
          issuerName: typeof issuer.nome === 'string' ? issuer.nome.slice(0, 200) : null,
          issuedAt: typeof item.emissao === 'string' ? item.emissao : null,
          totalCents: typeof item.valor_cents === 'number' && Number.isSafeInteger(item.valor_cents) ? item.valor_cents : null,
          status: situation === 'autorizada' || situation === 'cancelada' || situation === 'denegada' ? situation : 'desconhecida',
          manifestation,
          providerVersion: typeof item.nsu === 'string' ? item.nsu : null,
        }];
      }),
      nextCursor: typeof json?.proximo_cursor === 'string' && json.proximo_cursor.length > 0 ? json.proximo_cursor : null,
    };
  }

  async manifest(ctx: ProviderContext, req: { accessKey: string; kind: ManifestKind; justification?: string }): Promise<ProviderEventOutcome> {
    this.guardContext(ctx, 'nfe');
    if (!/^[0-9A-Z]{44}$/u.test(req.accessKey) || !(MANIFEST_KINDS as readonly string[]).includes(req.kind)) {
      throw new OpenNotasV2Error('PEDIDO_INVALIDO', { message: 'Chave ou tipo de manifestação inválidos.' });
    }
    const justification = req.justification?.trim();
    if (req.kind === 'nao_realizada' && (!justification || justification.length < 15 || justification.length > 255)) {
      throw new OpenNotasV2Error('PEDIDO_INVALIDO', { message: 'Operação não realizada exige justificativa de 15 a 255 caracteres.' });
    }
    // O contrato não recebe chave de idempotência aqui: o emissor devolve a mesma manifestação quando ela já está registrada.
    const response = await this.request(ctx, 'POST', `/v2/recebidos/${req.accessKey}/manifestacao?ambiente=${ambienteDosRecebidos(ctx.environment)}`, {
      body: { tipo: req.kind, ...(justification ? { justificativa: justification } : {}) },
    });
    const json = parseJson(response.bytes);
    this.throwForProblem(response, json, 'manifestação');
    return json ? eventOutcomeFromV2('nfe', manifestacaoDoContrato(json), null, ctx.environment, { kind: 'recebido', accessKey: req.accessKey }) : { status: 'situacao_incerta', raw: {} };
  }

  /** F4-D5 (junção da D6, ONB-072): A1 para o cofre do open_notas_br (`POST /v1/me/certificados`, mantida no v2). */
  async uploadCertificate(ctx: ProviderContext, req: ProviderCertificateUpload): Promise<ProviderCertificateReceipt> {
    this.guardContext(ctx, null);
    return uploadOpenNotasCertificate(
      { baseUrl: this.baseUrl, fetch: this.fetchImpl, timeoutMs: this.timeoutMs },
      { apiKey: ctx.credential.apiKey, ...(ctx.requestId ? { requestId: ctx.requestId } : {}) },
      req,
    );
  }

  /** F4-PEND-SRV (item 1): apaga o A1 no cofre do open_notas_br (`DELETE /v1/me/certificados/{id}`, mantida no v2). */
  async removeCertificate(ctx: ProviderContext, req: { providerCertificateRef: string | null; sha256Fingerprint: string }): Promise<{ removed: boolean }> {
    this.guardContext(ctx, null);
    return removeOpenNotasCertificate(
      { baseUrl: this.baseUrl, fetch: this.fetchImpl, timeoutMs: this.timeoutMs },
      { apiKey: ctx.credential.apiKey, ...(ctx.requestId ? { requestId: ctx.requestId } : {}) },
      req,
    );
  }

  verifyWebhook(rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): OpenNotasV2WebhookNotice {
    return verifyOpenNotasV2Webhook({ secrets: this.webhookSecrets }, rawBody, headers, this.now());
  }

  async healthCheck(ctx: ProviderContext): Promise<ProviderHealth> {
    const started = this.now().getTime();
    const report = (status: ProviderHealth['status'], message: string, measured = true): ProviderHealth => ({
      status,
      checkedAt: this.now().toISOString(),
      latencyMs: measured ? Math.max(this.now().getTime() - started, 0) : null,
      message,
    });
    try {
      if (!ctx.credential.apiKey) return report('nao_configurado', 'Emissor fiscal pronto, aguardando a chave da empresa.', false);
      this.guardContext(ctx, null);
      const version = await this.request(null, 'GET', '/v2/version', {});
      const body = parseJson(version.bytes);
      if (version.status !== 200 || !body) return report('falha', 'O emissor fiscal não respondeu a versão do contrato v2.');
      if (body.contrato !== 2) return report('degradado', 'O emissor fiscal respondeu outra versão de contrato (esperado: 2).');
      const capabilities = await this.request(ctx, 'GET', '/v2/capacidades', {});
      if (capabilities.status === 401 || capabilities.status === 403) return report('falha', 'O emissor fiscal recusou a chave da empresa.');
      if (capabilities.status !== 200) return report('falha', 'O emissor fiscal não confirmou as capacidades da empresa.');
      return report('ok', this.mode === 'simulador' ? 'Simulador do emissor fiscal (contrato v2) respondendo — sem valor fiscal.' : 'Emissor fiscal respondendo.');
    } catch {
      return report('falha', 'O emissor fiscal não respondeu.');
    }
  }

  async registerEvent(
    ctx: ProviderContext,
    req: { type: DocumentKind; reference: string; kind: ProviderEventKind; idempotencyKey: string; data: Readonly<Record<string, unknown>> },
  ): Promise<ProviderEventOutcome> {
    this.guardContext(ctx, req.type);
    const reference = this.checkedReference(req.reference);
    const unavailable = EVENTOS_INDISPONIVEIS[req.type]?.[req.kind];
    if (unavailable) throw new OpenNotasV2Error('CAPACIDADE_INDISPONIVEL', { message: `${unavailable} Nada foi enviado.` });
    if (req.kind === 'manifestacao' || !CONTRACT_BY_MODEL[req.type]?.events.includes(req.kind)) {
      throw new OpenNotasV2Error('EVENTO_INEXISTENTE_NO_MODELO', { message: `Evento "${req.kind}" no modelo "${req.type}". Nada foi enviado.` });
    }
    if (typeof req.idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(req.idempotencyKey)) {
      throw new OpenNotasV2Error('PEDIDO_INVALIDO', { message: 'Chave de idempotência do evento inválida (8 a 100 caracteres).' });
    }
    const units = unitProblems(req.data, 'dados');
    if (units.length > 0) throw new OpenNotasV2Error('PEDIDO_INVALIDO', { message: 'Dados do evento fora das unidades do contrato.', details: units });
    const { dados, avisos } = dadosDoEvento(req.type, req.kind, req.data);
    const idempotencia = idempotenciaDoEvento(req.idempotencyKey);
    const response = await this.request(ctx, 'POST', `/v2/${OPEN_NOTAS_V2_ROUTE[req.type]}/documentos/${reference}/eventos`, {
      body: { tipo: tipoDoEvento(req.kind), idempotencia, dados },
      idempotencyKey: idempotencia,
    });
    const json = parseJson(response.bytes);
    if (response.status === 200 || response.status === 201) {
      const outcome = await this.eventOutcome(ctx, req.type, reference, req.kind, json ?? {});
      return avisos.length > 0 ? { ...outcome, raw: { ...outcome.raw, avisos_dz23: avisos } } : outcome;
    }
    const problem = readOpenNotasV2Problem(json, response.status);
    if (problem && handlingFor(problem, response.status).kind === 'state') return { status: 'situacao_incerta', raw: sanitizeOpenNotasV2(json) };
    this.throwForProblem(response, json, 'evento');
    return { status: 'situacao_incerta', raw: sanitizeOpenNotasV2(json) };
  }

  /**
   * O que o emissor respondeu do evento, com a prova completa. FIX-O8 (item 6): evento de nota com chave só vale com a chave da nota
   * e o ambiente na prova; o contrato só os põe ali no transporte e na NFS-e — nos outros modelos eles vêm do XML do evento
   * (`retEvento`). A chave da nota é a do documento no emissor. Não deu para ler: fica incerto e a reconsulta conclui.
   */
  private async eventOutcome(ctx: ProviderContext, type: DocumentKind, reference: string, kind: ProviderEventKind, body: Record<string, unknown>): Promise<ProviderEventOutcome> {
    const event = eventoDoContrato(body);
    if (event.estado !== 'registrado' || !isRecord(event.prova)) return eventOutcomeFromV2(type, event, expectedEventCode(type, kind), ctx.environment);
    return eventOutcomeFromV2(type, await this.withEventIdentity(ctx, type, reference, kind, event), expectedEventCode(type, kind), ctx.environment);
  }

  private async withEventIdentity(ctx: ProviderContext, type: DocumentKind, reference: string, kind: ProviderEventKind, event: Record<string, unknown>): Promise<Record<string, unknown>> {
    const prova = { ...(event.prova as Record<string, unknown>) };
    try {
      if (modelHasAccessKey(type) && (prova.chave === undefined || prova.tpAmb === undefined) && typeof event.nSeqEvento === 'number') {
        const xml = inspectFiscalXml(await this.downloadXml(ctx, { type, reference, event: { kind, sequence: event.nSeqEvento } }));
        if (xml.accessKey) prova.chave = xml.accessKey;
        if (xml.environment) prova.tpAmb = xml.environment;
      }
      if (isRecord(event.documento)) return { ...event, prova };
      const current = await this.request(ctx, 'GET', `/v2/${OPEN_NOTAS_V2_ROUTE[type]}/documentos/${reference}`, {});
      const documento = current.status === 200 ? parseJson(current.bytes) : null;
      return { ...event, prova, ...(documento ? { documento } : {}) };
    } catch {
      return { ...event, prova };
    }
  }

  /** Documento cancelado ou encerrado: junta a prova do evento, que o contrato só traz na lista de eventos. */
  private async withEventProof(ctx: ProviderContext, type: DocumentKind, reference: string, json: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!faltaProvaDoEvento(json)) return json;
    try {
      return comProvaDoEvento(json, await this.listEvents(ctx, { type, reference }));
    } catch {
      return json; // sem a lista, a nota fica sem a prova: a conferência de quem lê a mantém pendente.
    }
  }

  /** Linha do tempo dos eventos do documento, com prova (ONB-040), sem segredo. */
  async listEvents(ctx: ProviderContext, req: { type: DocumentKind; reference: string }): Promise<Array<Record<string, unknown>>> {
    this.guardContext(ctx, req.type);
    const reference = this.checkedReference(req.reference);
    const response = await this.request(ctx, 'GET', `/v2/${OPEN_NOTAS_V2_ROUTE[req.type]}/documentos/${reference}/eventos`, {});
    this.throwForProblem(response, parseJson(response.bytes), 'eventos');
    return parseList(response.bytes).map((item) => sanitizeOpenNotasV2(eventoDoContrato(item)));
  }

  /**
   * F4-FIX-O16 (I-3): o último evento de cancelamento do documento (`GET …/eventos`, item `tipo: cancelamento`), lido pela
   * reconsulta da nota em `cancelamento_pendente`. `rejeitado` só com `estado: rejeitado` explícito; registrado só com a prova
   * conferida (a mesma regra do pedido, `eventOutcomeFromV2`); sem item de cancelamento, `null` (nada a dizer: fica pendente).
   */
  async cancellationEvent(ctx: ProviderContext, req: { type: DocumentKind; reference: string; eventKey?: string }): Promise<ProviderEventOutcome | null> {
    const items = (await this.listEvents(ctx, req)).filter((item) => item.tipo === 'cancelamento');
    // FIX-O18 (R3): vale o de MAIOR `nSeqEvento` numérico (a lista não promete ordem); empate: o que vem depois. FIX-O19 (T7): evento
    // sem número nunca vence um numerado só por vir depois; e um cancelamento `registrado` COM a prova do evento vence qualquer
    // recusa, de qualquer número (o cancelamento registrado na autoridade não volta a nota a "autorizada" por causa de uma recusa
    // posterior, como a de duplicidade) — se a prova não puder ser conferida aqui, fica incerto, nunca recusado.
    const sequenceOf = (item: Record<string, unknown>) => {
      const value = typeof item.nSeqEvento === 'number' ? item.nSeqEvento : typeof item.nSeqEvento === 'string' && /^\d{1,3}$/u.test(item.nSeqEvento) ? Number(item.nSeqEvento) : -1;
      return Number.isSafeInteger(value) && value >= 0 ? value : -1;
    };
    const latest = (candidates: ReadonlyArray<Record<string, unknown>>) => candidates
      .reduce<Record<string, unknown> | undefined>((best, item) => (best === undefined || sequenceOf(item) >= sequenceOf(best) ? item : best), undefined);
    // FIX-O20: `registrado` declarado vence a recusa mesmo sem a prova (aí fica incerto, abaixo); sem estado (ausente ou nulo), só com a prova.
    const registered = items.filter((item) => item.estado === 'registrado' || (item.estado == null && isRecord(item.prova)));
    // FIX-O21 (V1): fora os registrados (de qualquer pedido), só vale o item DO PEDIDO ATUAL — o que traz na listagem (`idempotencia`)
    // a chave do evento enviada por este pedido. A recusa de um pedido antigo (que a lista guarda para sempre), a recusa sem a chave
    // ou a leitura sem `eventKey` não dizem nada: a nota fica pendente (falha fechada, até o alerta de 72 h).
    const ownKey = typeof req.eventKey === 'string' && req.eventKey !== '' ? idempotenciaDoEvento(req.eventKey) : null;
    const ownRequest = ownKey === null ? [] : items.filter((item) => item.idempotencia === ownKey);
    // Entre os registrados, o que traz a prova vence o que não traz (a prova já disponível não se perde por um item posterior sem ela).
    let last = latest(registered.filter((item) => isRecord(item.prova))) ?? latest(registered) ?? latest(ownRequest);
    if (!last) return null;
    // R27-B0: o pedido atual está incerto no emissor → ele pergunta à autoridade (nunca reenvia) antes de o DZ23 concluir algo.
    if (last.estado === 'situacao_incerta' && ownKey !== null && last.idempotencia === ownKey && reconsultaEvento(req.type)) {
      const response = await this.request(ctx, 'POST', `/v2/${OPEN_NOTAS_V2_ROUTE[req.type]}/documentos/${this.checkedReference(req.reference)}/eventos/${encodeURIComponent(ownKey)}/reconsultar`, {});
      const json = parseJson(response.bytes);
      if (response.status === 200 && json) last = eventoDoContrato(json);
    }
    const estado = typeof last.estado === 'string' ? last.estado : isRecord(last.prova) ? 'registrado' : 'situacao_incerta';
    const event = { ...last, estado };
    if (estado !== 'registrado' || !isRecord(last.prova)) return eventOutcomeFromV2(req.type, event, expectedEventCode(req.type, 'cancelamento'), ctx.environment);
    return eventOutcomeFromV2(req.type, await this.withEventIdentity(ctx, req.type, this.checkedReference(req.reference), 'cancelamento', event), expectedEventCode(req.type, 'cancelamento'), ctx.environment);
  }

  /** Próximo número, reservados e lacunas da série (ONB-023; o DZ23 só mostra e propõe inutilização onde vigente). */
  async series(ctx: ProviderContext, req: { type: DocumentKind; series: string }): Promise<Record<string, unknown>> {
    this.guardContext(ctx, req.type);
    if (!/^\d{1,3}$/u.test(req.series)) throw new OpenNotasV2Error('PEDIDO_INVALIDO', { message: 'Série inválida.' });
    const response = await this.request(ctx, 'GET', `/v2/${OPEN_NOTAS_V2_ROUTE[req.type]}/series/${req.series}`, {});
    const json = parseJson(response.bytes);
    this.throwForProblem(response, json, 'série');
    return serieDoContrato(sanitizeOpenNotasV2(json));
  }

  /**
   * Configuração fiscal da empresa no emissor (serviço, ISS e regime da NFS-e; município). Leitura ANTES do envio: falhou, nada saiu —
   * nunca vira situação incerta.
   */
  private async fiscalConfig(ctx: ProviderContext): Promise<ConfigFiscalDoEmissor[]> {
    let response: HttpResult;
    try {
      response = await this.request(ctx, 'GET', '/v1/me/config-fiscal', {});
    } catch (error) {
      throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE', { message: 'O emissor fiscal não respondeu a configuração fiscal da empresa. Nada foi enviado; tente de novo em alguns minutos.', cause: error });
    }
    if (response.status === 401 || response.status === 403) throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    if (response.status !== 200) throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE', { message: 'O emissor fiscal não informou a configuração fiscal da empresa. Nada foi enviado; tente de novo em alguns minutos.' });
    return parseList(response.bytes);
  }

  // -------------------------------------------------------------------------------------------

  /**
   * R27: o emissor declara que aceita a NF-e sem os grupos PIS e COFINS (pedido ONB-R27-12, em aberto: `conteudo_fiscal.pis_cofins_opcional`
   * com `disponivel` e `desde`)? Só pergunta quando a nota tem os dois extintos. Leitura ANTES do envio: falhou, nada saiu. Sem a
   * declaração, ou com ela fora do formato, vale `false`.
   */
  private async acceptsWithoutPisCofins(ctx: ProviderContext, type: DocumentKind, document: ProviderDocument): Promise<boolean> {
    const { tributosExtintos, identificacao } = document as { tributosExtintos?: unknown[]; identificacao?: { dhEmi?: unknown } };
    if (type !== 'nfe' || !Array.isArray(tributosExtintos) || tributosExtintos.length === 0) return false;
    const since = nfeSemPisCofinsDesde(await this.declaredModels(ctx));
    return since !== null && since <= String(identificacao?.dhEmi ?? '').slice(0, 10);
  }

  /** Os modelos de `GET /v2/capacidades`, lidos ANTES do envio: falhou, nada saiu. */
  private async declaredModels(ctx: ProviderContext): Promise<unknown[]> {
    const unreachable = (cause?: unknown) => new ProviderError('FISCAL_PROVIDER_UNREACHABLE', { message: 'O emissor fiscal não informou o que aceita na nota. Nada foi enviado; tente de novo em alguns minutos.', cause });
    let response: HttpResult;
    try {
      response = await this.request(ctx, 'GET', '/v2/capacidades', {});
    } catch (error) {
      throw unreachable(error);
    }
    if (response.status === 401 || response.status === 403) throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    const json = parseJson(response.bytes);
    if (response.status !== 200 || !Array.isArray(json?.modelos)) throw unreachable();
    return json.modelos;
  }

  /** Modelo, credencial e ambiente antes de qualquer chamada. */
  private guardContext(ctx: ProviderContext, type: DocumentKind | null): void {
    if (type !== null && (!isDocumentKind(type) || !hasEngine(type))) throw capabilityUnavailable(`o modelo "${String(type)}"`);
    if (type === 'nfse') throw new OpenNotasV2Error('MODELO_SEM_MOTOR', { message: NFSE_MUNICIPAL_SEM_MOTOR });
    // Simulador ⇔ ambiente `simulacao`; o modo real nunca responde por simulação.
    assertEnvironmentAuthority(ctx.environment, this.mode === 'simulador' ? 'simulador' : authorityFor(type ?? 'nfe', 'homologacao'));
    if (!ctx.credential.apiKey) throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED');
  }

  private checkedReference(reference: string): string {
    if (!isOpenNotasV2Reference(reference)) {
      throw new OpenNotasV2Error('PEDIDO_INVALIDO', { message: 'Referência da nota fora do formato do contrato (32 posições [A-Za-z0-9]).' });
    }
    return reference;
  }

  /** Resposta de emissão/consulta: estado do documento, estado por problema (incerto/processando) ou erro tipado. */
  private async documentResponse(ctx: ProviderContext, type: DocumentKind, reference: string, response: HttpResult, what: string, expected?: Record<string, number>): Promise<OpenNotasV2Outcome> {
    const json = parseJson(response.bytes);
    if ((response.status === 200 || response.status === 201) && json && typeof json.estado === 'string') {
      return outcomeFromV2(ctx, type, await this.withEventProof(ctx, type, reference, json), response.status, { reference, ...(expected ? { expected } : {}) });
    }
    const problem = readOpenNotasV2Problem(json, response.status);
    if (problem) {
      const handling = handlingFor(problem, response.status);
      if (handling.kind === 'state') return outcomeFromV2(ctx, type, json ?? {}, response.status, { forced: handling.status, providerStatus: problem.code });
    }
    this.throwForProblem(response, json, what);
    // 2xx sem estado ou 5xx sem problema: o pedido chegou e pode ter emitido.
    return outcomeFromV2(ctx, type, json ?? {}, response.status, { forced: 'situacao_incerta', providerStatus: `http_${response.status}` });
  }

  /**
   * Erro do contrato → erro tipado; credencial, rota e indisponibilidade → erro da porta. 5xx sem problema e 2xx passam
   * (quem chama decide). `allow` = códigos que o chamador trata.
   */
  private throwForProblem(response: HttpResult, json: Record<string, unknown> | null, what: string, allow: readonly string[] = []): void {
    if (response.status >= 200 && response.status < 300) return;
    const problem = readOpenNotasV2Problem(json, response.status);
    if (problem && allow.includes(problem.code)) return;
    if (response.status === 401) throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    // FIX-CODEX-O6 (C3): 5xx sem o "não foi processado" declarado não vira erro de "não saiu" (segue para a incerteza abaixo).
    const undeclared5xx = response.status >= 500 && !(problem && neverSent(problem));
    if (problem && !problem.mayHaveBeenProcessed && !undeclared5xx) throw errorFromProblem(problem);
    if (response.status === 403) throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    if (response.status === 429 || response.status === 503) {
      throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE', { message: `O emissor fiscal está ocupado (${what}). O pedido não foi processado; tente de novo em alguns minutos.` });
    }
    if (response.status === 404 || response.status === 405) {
      throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: `O emissor fiscal não reconheceu a rota de ${what}. Confira o endereço do serviço (OPEN_NOTAS_BR_BASE_URL) e a versão do contrato.` });
    }
    if (response.status >= 400 && response.status < 500) {
      throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: `O emissor fiscal recusou o pedido de ${what} sem dizer o motivo.` });
    }
    if (problem?.mayHaveBeenProcessed || response.status >= 500) {
      if (what === 'emissão' || what === 'consulta') return; // documentResponse marca situacao_incerta
      throw new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST', { message: `O emissor fiscal respondeu com erro (${what}). O DZ23 reconsulta antes de qualquer repetição.` });
    }
  }

  private async request(
    ctx: ProviderContext | null,
    method: 'GET' | 'POST',
    path: string,
    options: { body?: unknown; idempotencyKey?: string; accept?: string; maxBytes?: number },
  ): Promise<HttpResult> {
    const headers: Record<string, string> = { accept: options.accept ?? 'application/json' };
    if (ctx) headers['x-api-key'] = ctx.credential.apiKey;
    if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (ctx?.requestId) headers['x-request-id'] = ctx.requestId.slice(0, 128);

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(new URL(`${this.baseUrl}${path}`), {
          method,
          headers,
          ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
          redirect: 'error',
          signal: controller.signal,
        });
      } catch (error) {
        if (timedOut) throw new ProviderError('FISCAL_PROVIDER_TIMEOUT', { cause: error });
        if (failedBeforeSending(error)) throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE', { cause: error });
        throw new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST', { cause: error });
      }
      try {
        const bytes = await readWithLimit(response, options.maxBytes ?? MAX_JSON_BYTES);
        return { status: response.status, bytes: ctx ? withoutSecret(bytes, ctx.credential.apiKey) : bytes, headers: response.headers };
      } catch (error) {
        if (error instanceof ResponseTooLarge) throw new ProviderError('FISCAL_PROVIDER_RESPONSE_TOO_LARGE');
        if (timedOut) throw new ProviderError('FISCAL_PROVIDER_TIMEOUT', { cause: error });
        throw new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST', { cause: error });
      }
    } finally {
      clearTimeout(timer);
    }
  }
}

/** O emissor pode repetir a chave da conexão no texto da resposta: ela sai aqui, antes de virar mensagem, aviso ou resposta guardada. */
function withoutSecret(bytes: Buffer, secret: string): Buffer {
  return secret !== '' && bytes.includes(secret) ? Buffer.from(bytes.toString('utf8').replaceAll(secret, '[chave]'), 'utf8') : bytes;
}

async function readWithLimit(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ResponseTooLarge();
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
