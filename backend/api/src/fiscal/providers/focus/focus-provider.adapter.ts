/**
 * F4-D2: adaptador da Focus NFe para a porta v2 (`FiscalProviderClientV2`, D1). Usa o cliente HTTP de
 * `fiscal-focus/focus-nfe.client.ts` (hosts oficiais, 15 s, `redirect: 'error'`, limite de resposta,
 * sanitização) e devolve SEMPRE estado canônico por `mapProviderStatus` (status só da fonte).
 *
 * Caminhos da API v2 conferidos na documentação pública baixada na K1
 * (`evidencias/F04/K1/fontes/focus-doc-api/`, FOCUS_API):
 *   emitir        POST   /v2/{nfe|nfce|nfse|nfsen}?ref=REF            (NFC-e aceita `completa=1`)
 *   consultar     GET    /v2/{nfe|nfce|nfse|nfsen}/REF                (NF-e/NFC-e com `completa=1`: protocolo)
 *   cancelar      DELETE /v2/{nfe|nfce|nfse|nfsen}/REF  {justificativa}
 *   CC-e          POST   /v2/nfe/REF/carta_correcao  {correcao}
 *   inutilizar    POST   /v2/{nfe|nfce}/inutilizacao  {cnpj, serie, numero_inicial, numero_final, justificativa}
 *   recebidas     GET    /v2/nfes_recebidas?cnpj=&versao=           (cabeçalhos X-Total-Count, X-Max-Version)
 *   manifestar    POST   /v2/nfes_recebidas/CHAVE/manifesto  {tipo, justificativa}
 *   gatilhos      GET    /v2/hooks (saúde: lista, não emite, não gera custo)
 *   XML e DANFE   GET    no `caminho_*` que a própria consulta devolve (mesmo host).
 *
 * Ruling R-F4-04: NF-e/NFC-e só "autorizada" com protocolo de 15 dígitos — por isso a consulta usa
 * `completa=1`, e a emissão síncrona que volta "autorizado" sem protocolo é reconsultada na hora.
 * "Cancelada" só com o protocolo do EVENTO: a resposta do cancelamento da NF-e não traz `numero_protocolo`
 * (só a da NFC-e traz), então o adaptador lê o `nProt` do XML do evento (`caminho_xml_cancelamento`,
 * `retEvento/infEvento`, cStat 135/155) baixado da própria Focus. Sem protocolo: `cancelamento_pendente`.
 *
 * BLOCKED (aguardando documentação/credencial, nada inventado):
 *  - DANFSE (PDF da NFS-e): a Focus devolve `url_danfse` em outro host (S3), fora da lista de hosts;
 *  - protocolo do cancelamento da NFS-e: a resposta documentada é só `{status: "cancelado"}`; fica
 *    `cancelamento_pendente` até a documentação/credencial mostrar onde vem o protocolo;
 *  - corpo da NFS-e Nacional pela Focus (`/v2/nfsen`): sem a tabela de campos da DPS (o piloto é a D3).
 *
 * Ambiente → host: `producao` → api.focusnfe.com.br; `homologacao` → homologacao.focusnfe.com.br;
 * `simulacao` → só o simulador local (FISCAL_SIMULATOR=on, loopback, nunca em produção). Resultado da
 * simulação é sempre `environment = 'simulacao'` e `authority = 'simulador'` (sem valor fiscal).
 */

import { decimalStringToCents } from '../../../../../shared/src/fiscal-math.js';
import { FiscalFocusError } from '../../../fiscal-focus/fiscal-focus.errors.js';
import {
  FOCUS_TIMEOUT_MS,
  FocusNfeClient,
  isFocusSimulatorUrl,
  type FocusExchangeRequest,
  type FocusExchangeResponse,
} from '../../../fiscal-focus/focus-nfe.client.js';
import type { FiscalProviderCredential } from '../../../fiscal-focus/fiscal-focus.types.js';
import type {
  CanonicalFiscalStatus,
  DocumentKind,
  FiscalEnvironment,
  FiscalProviderClientV2,
  ManifestKind,
  ProviderCapabilities,
  ProviderContext,
  ProviderDocument,
  ProviderEventOutcome,
  ProviderHealth,
  ProviderOutcome,
  ProviderRejection,
  ProviderWebhookNotice,
  ReceivedSummary,
} from '../fiscal-provider.port.js';
import { MANIFEST_KINDS } from '../fiscal-provider.port.js';
import { ProviderError, isProviderError, type FiscalProviderErrorCode } from '../provider-errors.js';
import { assertEnvironmentAuthority, authorityFor, isValidAccessKey, mapProviderStatus } from '../status-mapping.js';
import { FocusPayloadError, toFocusPayload, type FocusDocumentInput } from './focus-payload.mapper.js';
import { verifyFocusWebhook, type FocusWebhookConfig } from './focus-webhook.js';

export const FOCUS_PRODUCTION_URL = 'https://api.focusnfe.com.br';
export const FOCUS_HOMOLOGATION_URL = 'https://homologacao.focusnfe.com.br';

const PATH_BY_KIND: Readonly<Record<DocumentKind, string>> = Object.freeze({
  nfe: 'nfe',
  nfce: 'nfce',
  nfse: 'nfse',
  nfse_nacional: 'nfsen',
});

const REFERENCE_PATTERN = /^[A-Za-z0-9_-]{1,100}$/u;
const PROTOCOL_PATTERN = /^\d{15}$/u;
/** cStat de evento registrado (MOC 7.0 item 5.2) e de inutilização homologada (102). */
const EVENT_REGISTERED_SEFAZ = new Set(['135', '136', '155']);
const VOID_REGISTERED_SEFAZ = new Set(['102']);
/** Duplicidade de evento (MOC 7.0: 573): o evento pode já existir; nunca é recusa simples. */
const EVENT_DUPLICITY_SEFAZ = new Set(['573']);
/** Códigos da Focus para "esta referência já existe" (reference_emitir_nfe.md, 422). */
const ALREADY_EXISTS_CODES = new Set(['already_processed', 'pending_operation']);
/** Campos do corpo que não entram em `raw`: a requisição completa (dados do destinatário) volta só no XML. */
const RAW_EXCLUDED_KEYS = new Set(['requisicao_nota_fiscal']);

export interface FocusProviderAdapterOptions {
  /** Cliente HTTP; padrão: um `FocusNfeClient` no modo simulador só se `simulatorUrl` vier. */
  client?: FocusNfeClient;
  /** URL do simulador local (FISCAL_SIMULATOR=on). Sem ela, `simulacao` responde NOT_CONNECTED. */
  simulatorUrl?: string | null;
  webhook?: FocusWebhookConfig | null;
  fetch?: typeof fetch;
  timeoutMs?: number;
  nodeEnv?: string;
  /** Relógio só para o cartão de saúde (`checkedAt`, latência). */
  now?: () => number;
}

interface CallContext {
  ctx: ProviderContext;
  credential: FiscalProviderCredential;
}

function rejection(code: string, message: string): ProviderRejection {
  return { code: code.slice(0, 60), message: message.slice(0, 500) };
}

function text(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function rawOf(payload: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(payload).filter(([key]) => !RAW_EXCLUDED_KEYS.has(key)));
}

function errorMessage(payload: Record<string, unknown>): ProviderRejection {
  const first = Array.isArray(payload.erros) ? record(payload.erros[0]) : undefined;
  const code = text(payload.status_sefaz) ?? text(first?.codigo) ?? text(payload.codigo) ?? 'erro';
  const message = text(payload.mensagem_sefaz) ?? text(first?.mensagem) ?? text(payload.mensagem)
    ?? 'O provedor fiscal recusou o pedido sem informar o motivo.';
  return rejection(code, message);
}

/**
 * `nProt` do evento no XML devolvido pela Focus (procEventoNFe → retEvento → infEvento). Só aceita o
 * evento do tipo pedido (110111 cancelamento, 110110 CC-e) com cStat 135/136/155.
 */
export function eventProtocolFromXml(xml: string, eventType: '110111' | '110110'): { protocol: string; registeredAt?: string } | null {
  const retEvento = /<retEvento\b[\s\S]*?<\/retEvento>/u.exec(xml)?.[0];
  if (!retEvento) return null;
  const tag = (name: string) => new RegExp(`<${name}>([^<]{1,64})</${name}>`, 'u').exec(retEvento)?.[1]?.trim();
  if (tag('tpEvento') !== eventType) return null;
  const status = tag('cStat');
  if (!status || !EVENT_REGISTERED_SEFAZ.has(status)) return null;
  const protocol = tag('nProt');
  if (!protocol || !PROTOCOL_PATTERN.test(protocol)) return null;
  const registeredAt = tag('dhRegEvento');
  return registeredAt ? { protocol, registeredAt } : { protocol };
}

function convertError(error: unknown): ProviderError {
  if (isProviderError(error)) return error;
  if (error instanceof FiscalFocusError) {
    const byCode: Partial<Record<string, FiscalProviderErrorCode>> = {
      FISCAL_PROVIDER_TIMEOUT: 'FISCAL_PROVIDER_TIMEOUT',
      FISCAL_PROVIDER_CONNECTION_LOST: 'FISCAL_PROVIDER_CONNECTION_LOST',
      FISCAL_PROVIDER_UNREACHABLE: 'FISCAL_PROVIDER_UNREACHABLE',
      FISCAL_PROVIDER_RESPONSE_TOO_LARGE: 'FISCAL_PROVIDER_RESPONSE_TOO_LARGE',
      FISCAL_PROVIDER_CREDENTIAL_REJECTED: 'FISCAL_PROVIDER_CREDENTIAL_REJECTED',
      FISCAL_PROVIDER_BASE_URL_INVALID: 'FISCAL_PROVIDER_NOT_CONNECTED',
      FISCAL_PROVIDER_PATH_INVALID: 'FISCAL_PROVIDER_REJECTED',
      FISCAL_DOCUMENT_NOT_FOUND: 'FISCAL_PROVIDER_REJECTED',
      FISCAL_PROVIDER_REJECTED: 'FISCAL_PROVIDER_REJECTED',
    };
    const code = byCode[error.code];
    if (code) return new ProviderError(code, { cause: error });
  }
  // Erro desconhecido depois de começar a chamada: na dúvida, "pode ter chegado" (reconsultar antes de reenviar).
  return new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST', { cause: error });
}

function originOf(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function invalid(message: string): ProviderError {
  return new ProviderError('FISCAL_PROVIDER_REJECTED', { message });
}

function assertReference(reference: string): void {
  if (typeof reference !== 'string' || !REFERENCE_PATTERN.test(reference)) {
    throw invalid('Referência da nota inválida para a Focus NFe (1 a 100 caracteres: letras, números, "_" ou "-"). Nada foi enviado.');
  }
}

function assertLength(value: string, min: number, max: number, what: string): void {
  const length = typeof value === 'string' ? value.trim().length : 0;
  if (length < min || length > max) throw invalid(`${what} precisa ter de ${min} a ${max} caracteres. Nada foi enviado.`);
}

export class FocusProviderAdapter implements FiscalProviderClientV2 {
  readonly id = 'focus_nfe' as const;
  private readonly client: FocusNfeClient;
  private readonly simulatorUrl: string | null;
  private readonly webhook: FocusWebhookConfig | null;
  private readonly now: () => number;

  constructor(options: FocusProviderAdapterOptions = {}) {
    const simulatorUrl = options.simulatorUrl ?? null;
    if (simulatorUrl !== null && !isFocusSimulatorUrl(simulatorUrl)) {
      throw new Error('FISCAL_SIMULATOR_REQUIRES_LOOPBACK_URL: o simulador da Focus NFe roda em http://127.0.0.1, localhost ou ::1.');
    }
    this.client = options.client ?? new FocusNfeClient({
      ...(options.fetch ? { fetch: options.fetch } : {}),
      timeoutMs: options.timeoutMs ?? FOCUS_TIMEOUT_MS,
      simulator: simulatorUrl !== null,
      ...(options.nodeEnv !== undefined ? { nodeEnv: options.nodeEnv } : {}),
    });
    if (simulatorUrl !== null && !this.client.simulatorMode) {
      throw new Error('FISCAL_SIMULATOR_CLIENT_MISMATCH: o cliente da Focus precisa estar no modo simulador para usar o simulador.');
    }
    this.simulatorUrl = simulatorUrl === null ? null : new URL(simulatorUrl).origin;
    this.webhook = options.webhook ?? null;
    this.now = options.now ?? Date.now;
  }

  capabilities(): ProviderCapabilities {
    return {
      documentTypes: ['nfe', 'nfce', 'nfse'],
      cancel: true,
      correctionLetter: true,
      voidNumbers: true,
      manifest: true,
      receivedDistribution: true,
      contingency: 'automatica_do_provedor',
      webhook: this.webhook !== null,
    };
  }

  async issue(ctx: ProviderContext, req: { type: DocumentKind; reference: string; document: ProviderDocument }): Promise<ProviderOutcome> {
    assertReference(req.reference);
    const call = this.callContext(ctx);
    let body: Record<string, unknown>;
    try {
      body = toFocusPayload({ ...(req.document as unknown as FocusDocumentInput), kind: req.type } as FocusDocumentInput);
    } catch (error) {
      if (error instanceof FocusPayloadError) {
        throw new ProviderError(
          error.code === 'FOCUS_PAYLOAD_KIND_UNAVAILABLE' ? 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE' : 'FISCAL_PROVIDER_REJECTED',
          { message: `${error.message} Nada foi enviado.`, cause: error },
        );
      }
      throw error;
    }
    const response = await this.exchange(call, {
      method: 'POST',
      path: `/v2/${PATH_BY_KIND[req.type]}`,
      query: { ref: req.reference, ...(req.type === 'nfce' ? { completa: '1' } : {}) },
      body,
    });
    const codigo = text(response.payload.codigo);
    // A Focus deduplica pela referência: "já processada"/"em processamento" → a verdade está na consulta.
    if (response.httpStatus === 422 && codigo !== undefined && ALREADY_EXISTS_CODES.has(codigo)) {
      return this.consult(ctx, { type: req.type, reference: req.reference });
    }
    const outcome = this.outcome(call, req.type, response);
    // Emissão síncrona "autorizado" sem a prova (protocolo de 15 dígitos): reconsulta com completa=1.
    if (response.payload.status === 'autorizado' && outcome.status !== 'autorizada') {
      return this.consult(ctx, { type: req.type, reference: req.reference });
    }
    return outcome;
  }

  async consult(ctx: ProviderContext, req: { type: DocumentKind; reference: string }): Promise<ProviderOutcome> {
    assertReference(req.reference);
    const call = this.callContext(ctx);
    const response = await this.consultRaw(call, req.type, req.reference);
    if (response.httpStatus === 404 && text(response.payload.codigo) === 'nao_encontrado') {
      // A Focus não tem a referência: o pedido não chegou. Reenviar com a MESMA referência é seguro (a Focus
      // deduplica por `ref`, 422 already_processed); por isso é `erro_envio`, não incerteza.
      return {
        ...this.outcome(call, req.type, response),
        status: 'erro_envio',
        rejection: rejection('nao_encontrado', 'A Focus NFe não encontrou nota com esta referência: o envio não chegou.'),
      };
    }
    return this.outcome(call, req.type, await this.withCancellationProtocol(call, req.type, response));
  }

  async cancel(
    ctx: ProviderContext,
    req: { type: DocumentKind; reference: string; justification: string },
  ): Promise<ProviderEventOutcome & { documentStatus: CanonicalFiscalStatus }> {
    assertReference(req.reference);
    assertLength(req.justification, 15, 255, 'A justificativa do cancelamento');
    const call = this.callContext(ctx);
    const response = await this.exchange(call, {
      method: 'DELETE',
      path: `/v2/${PATH_BY_KIND[req.type]}/${encodeURIComponent(req.reference)}`,
      body: { justificativa: req.justification.trim() },
    });
    const payload = response.payload;
    const raw = rawOf(payload);
    const ok = response.httpStatus >= 200 && response.httpStatus < 300;
    if (ok && payload.status === 'cancelado') {
      const enriched = await this.withCancellationProtocol(call, req.type, response);
      const documentStatus = mapProviderStatus('focus_nfe', req.type, enriched.payload, enriched.httpStatus, ctx.environment).status;
      const protocol = text(enriched.payload.numero_protocolo);
      const registeredAt = text(enriched.payload.data_evento_cancelamento);
      if (documentStatus === 'cancelada' && protocol) {
        return { status: 'registrado', protocol, ...(registeredAt ? { registeredAt } : {}), raw, documentStatus };
      }
      return { status: documentStatus === 'situacao_incerta' ? 'situacao_incerta' : 'processando', raw, documentStatus };
    }
    if (ok && payload.status === 'erro_cancelamento') {
      return { status: 'rejeitado', rejection: errorMessage(payload), raw, documentStatus: await this.documentStatus(ctx, req) };
    }
    const codigo = text(payload.codigo);
    if (response.httpStatus === 422 && codigo === 'already_processed') {
      // "Já cancelada": a prova vem da consulta (cancelada só com o protocolo do evento, R-F4-04).
      const consulted = await this.consult(ctx, { type: req.type, reference: req.reference });
      return consulted.status === 'cancelada'
        ? { status: 'registrado', raw, documentStatus: 'cancelada', ...this.cancelProtocolOf(consulted) }
        : { status: 'situacao_incerta', raw, documentStatus: consulted.status };
    }
    if ([400, 403, 415, 422].includes(response.httpStatus) && codigo !== undefined) {
      return { status: 'rejeitado', rejection: rejection(codigo, text(payload.mensagem) ?? 'Cancelamento recusado.'), raw, documentStatus: await this.documentStatus(ctx, req) };
    }
    this.throwIfCredentialRejected(response);
    return { status: 'situacao_incerta', raw, documentStatus: await this.documentStatus(ctx, req) };
  }

  async correctionLetter(ctx: ProviderContext, req: { reference: string; text: string }): Promise<ProviderEventOutcome> {
    assertReference(req.reference);
    assertLength(req.text, 15, 1000, 'O texto da carta de correção');
    const call = this.callContext(ctx);
    const response = await this.exchange(call, {
      method: 'POST',
      path: `/v2/nfe/${encodeURIComponent(req.reference)}/carta_correcao`,
      body: { correcao: req.text.trim() },
    });
    const payload = response.payload;
    const raw = rawOf(payload);
    const sequence = Number(text(payload.numero_carta_correcao));
    const sequenceField = Number.isSafeInteger(sequence) && sequence >= 1 && sequence <= 20 ? { sequence } : {};
    const sefaz = text(payload.status_sefaz);
    if (response.httpStatus >= 200 && response.httpStatus < 300 && payload.status === 'autorizado') {
      if (sefaz !== undefined && !EVENT_REGISTERED_SEFAZ.has(sefaz)) return { status: 'situacao_incerta', ...sequenceField, raw };
      const path = text(payload.caminho_xml_carta_correcao);
      const proof = path ? eventProtocolFromXml(await this.downloadText(call, path), '110110') : null;
      return proof
        ? { status: 'registrado', protocol: proof.protocol, ...(proof.registeredAt ? { registeredAt: proof.registeredAt } : {}), ...sequenceField, raw }
        : { status: 'situacao_incerta', ...sequenceField, raw };
    }
    if (response.httpStatus >= 200 && response.httpStatus < 300 && payload.status === 'erro_autorizacao') {
      return sefaz !== undefined && EVENT_DUPLICITY_SEFAZ.has(sefaz)
        ? { status: 'situacao_incerta', raw }
        : { status: 'rejeitado', rejection: errorMessage(payload), raw };
    }
    return this.requestRejection(response, raw);
  }

  async voidNumbers(
    ctx: ProviderContext,
    req: { model: '55' | '65'; series: string; from: number; to: number; justification: string },
  ): Promise<ProviderEventOutcome> {
    if (!/^\d{1,3}$/u.test(req.series)) throw invalid('Série inválida (1 a 3 dígitos). Nada foi enviado.');
    if (!Number.isSafeInteger(req.from) || !Number.isSafeInteger(req.to) || req.from < 1 || req.to < req.from || req.to > 999_999_999) {
      throw invalid('Faixa de numeração inválida (início ≥ 1 e fim ≥ início, até 999.999.999). Nada foi enviado.');
    }
    assertLength(req.justification, 15, 255, 'A justificativa da inutilização');
    const call = this.callContext(ctx);
    const response = await this.exchange(call, {
      method: 'POST',
      path: `/v2/${req.model === '55' ? 'nfe' : 'nfce'}/inutilizacao`,
      body: {
        cnpj: ctx.emitterCnpj,
        serie: req.series,
        numero_inicial: req.from,
        numero_final: req.to,
        justificativa: req.justification.trim(),
      },
    });
    const payload = response.payload;
    const raw = rawOf(payload);
    const sefaz = text(payload.status_sefaz);
    if (response.httpStatus >= 200 && response.httpStatus < 300 && payload.status === 'autorizado') {
      const protocol = text(payload.protocolo_sefaz);
      return protocol && PROTOCOL_PATTERN.test(protocol) && (sefaz === undefined || VOID_REGISTERED_SEFAZ.has(sefaz))
        ? { status: 'registrado', protocol, raw }
        : { status: 'situacao_incerta', raw };
    }
    if (response.httpStatus >= 200 && response.httpStatus < 300 && payload.status === 'erro_autorizacao') {
      return { status: 'rejeitado', rejection: errorMessage(payload), raw };
    }
    return this.requestRejection(response, raw);
  }

  async downloadXml(
    ctx: ProviderContext,
    req: { type: DocumentKind; reference: string; event?: { kind: string; sequence: number } },
  ): Promise<Uint8Array> {
    assertReference(req.reference);
    const call = this.callContext(ctx);
    const consulted = await this.consultRaw(call, req.type, req.reference);
    this.throwIfNotFound(consulted);
    const payload = consulted.payload;
    let path: string | undefined;
    if (!req.event) path = text(payload.caminho_xml_nota_fiscal);
    else if (req.event.kind === 'cancelamento') path = text(payload.caminho_xml_cancelamento);
    else if (req.event.kind === 'carta_correcao') {
      // A consulta aponta só a ÚLTIMA carta de correção (vale sempre a última, até 20).
      const latest = Number(text(payload.numero_carta_correcao));
      if (latest !== req.event.sequence) {
        throw new ProviderError('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', {
          message: 'A Focus NFe só entrega o XML da última carta de correção; as anteriores ficam no arquivo do DZ23.',
        });
      }
      path = text(payload.caminho_xml_carta_correcao);
    } else {
      throw new ProviderError('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', { message: 'Evento sem XML disponível na Focus NFe.' });
    }
    if (!path) throw invalid('O XML ainda não está disponível na Focus NFe. Consulte a nota de novo em instantes.');
    return this.download(call, path, 'application/xml');
  }

  async downloadPdf(ctx: ProviderContext, req: { type: DocumentKind; reference: string }): Promise<Uint8Array> {
    assertReference(req.reference);
    if (req.type === 'nfse' || req.type === 'nfse_nacional') {
      throw new ProviderError('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', {
        message: 'O PDF da NFS-e (DANFSE) fica num endereço externo da Focus ainda não liberado no DZ23 (aguardando documentação). Baixe o XML.',
      });
    }
    const call = this.callContext(ctx);
    const consulted = await this.consultRaw(call, req.type, req.reference);
    this.throwIfNotFound(consulted);
    const path = text(consulted.payload.caminho_danfe);
    if (!path) throw invalid('O DANFE ainda não está disponível na Focus NFe. Consulte a nota de novo em instantes.');
    // NFC-e: a documentação devolve o DANFE em HTML (`/notas_fiscais_consumidor/...html`), não em PDF.
    if (!/\.pdf$/iu.test(path)) {
      throw new ProviderError('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', {
        message: 'A Focus NFe entrega o DANFE desta nota em HTML, não em PDF (aguardando documentação). Baixe o XML.',
      });
    }
    return this.download(call, path, 'application/pdf');
  }

  async listReceived(ctx: ProviderContext, req: { cnpj: string; cursor: string | null }): Promise<{ items: ReceivedSummary[]; nextCursor: string | null }> {
    if (req.cnpj !== ctx.emitterCnpj) {
      // Nunca lista DF-e de outro CNPJ (nem de outra empresa do mesmo grupo) com a conexão desta empresa.
      throw invalid('O CNPJ das notas recebidas precisa ser o da empresa conectada. Nada foi consultado.');
    }
    if (req.cursor !== null && !/^\d{1,20}$/u.test(req.cursor)) throw invalid('Cursor das notas recebidas inválido.');
    const call = this.callContext(ctx);
    const response = await this.exchange(call, {
      method: 'GET',
      path: '/v2/nfes_recebidas',
      query: { cnpj: req.cnpj, ...(req.cursor !== null ? { versao: req.cursor } : {}) },
    });
    this.throwIfCredentialRejected(response);
    if (response.httpStatus < 200 || response.httpStatus >= 300) {
      throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: `A Focus NFe recusou a lista de notas recebidas: ${errorMessage(response.payload).message}` });
    }
    const list = Array.isArray(response.payload.resultado) ? response.payload.resultado : [];
    const items = list.map(record).filter((item): item is Record<string, unknown> => item !== undefined).map(receivedSummary)
      .filter((item): item is ReceivedSummary => item !== null);
    const highest = items.reduce<bigint | null>((max, item) => {
      const version = item.providerVersion === null ? null : BigInt(item.providerVersion);
      return version !== null && (max === null || version > max) ? version : max;
    }, null);
    const nextCursor = response.maxVersion ?? (highest === null ? null : String(highest));
    return { items, nextCursor };
  }

  async manifest(ctx: ProviderContext, req: { accessKey: string; kind: ManifestKind; justification?: string }): Promise<ProviderEventOutcome> {
    if (!isValidAccessKey(req.accessKey, '55')) throw invalid('Chave de acesso da NF-e inválida. Nada foi enviado.');
    if (!(MANIFEST_KINDS as readonly string[]).includes(req.kind)) throw invalid('Tipo de manifestação inválido. Nada foi enviado.');
    if (req.kind === 'nao_realizada') assertLength(req.justification ?? '', 15, 255, 'A justificativa da operação não realizada');
    const call = this.callContext(ctx);
    const response = await this.exchange(call, {
      method: 'POST',
      path: `/v2/nfes_recebidas/${req.accessKey}/manifesto`,
      body: { tipo: req.kind, ...(req.kind === 'nao_realizada' ? { justificativa: (req.justification ?? '').trim() } : {}) },
    });
    const payload = response.payload;
    const raw = rawOf(payload);
    const sefaz = text(payload.status_sefaz);
    if (response.httpStatus >= 200 && response.httpStatus < 300) {
      if (payload.status === 'evento_registrado') {
        const protocol = text(payload.protocolo);
        const registeredAt = text(payload.data_manifesto);
        return protocol && PROTOCOL_PATTERN.test(protocol) && (sefaz === undefined || EVENT_REGISTERED_SEFAZ.has(sefaz))
          ? { status: 'registrado', protocol, ...(registeredAt ? { registeredAt } : {}), raw }
          : { status: 'situacao_incerta', raw };
      }
      if (payload.status === 'erro') {
        return sefaz !== undefined && EVENT_DUPLICITY_SEFAZ.has(sefaz)
          ? { status: 'situacao_incerta', raw }
          : { status: 'rejeitado', rejection: errorMessage(payload), raw };
      }
      return { status: 'situacao_incerta', raw };
    }
    return this.requestRejection(response, raw);
  }

  verifyWebhook(rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): ProviderWebhookNotice {
    return verifyFocusWebhook(this.webhook, rawBody, headers);
  }

  async healthCheck(ctx: ProviderContext): Promise<ProviderHealth> {
    const checkedAt = () => new Date(this.now()).toISOString();
    let call: CallContext;
    try {
      call = this.callContext(ctx);
    } catch {
      return { status: 'nao_configurado', checkedAt: checkedAt(), latencyMs: null, message: 'Emissão de notas pronta, aguardando a credencial da Focus NFe.' };
    }
    const started = this.now();
    try {
      const response = await this.exchange(call, { method: 'GET', path: '/v2/hooks' });
      const latencyMs = Math.max(0, this.now() - started);
      if (response.httpStatus === 401 || response.httpStatus === 403) {
        return { status: 'falha', checkedAt: checkedAt(), latencyMs, message: 'A Focus NFe recusou a credencial da empresa.' };
      }
      if (response.httpStatus >= 200 && response.httpStatus < 300) {
        return {
          status: 'ok',
          checkedAt: checkedAt(),
          latencyMs,
          message: ctx.environment === 'simulacao' ? 'Simulador da Focus NFe respondendo (sem valor fiscal).' : 'Focus NFe respondendo.',
        };
      }
      return { status: 'degradado', checkedAt: checkedAt(), latencyMs, message: 'A Focus NFe respondeu com erro; tente de novo em instantes.' };
    } catch {
      return { status: 'falha', checkedAt: checkedAt(), latencyMs: Math.max(0, this.now() - started), message: 'Não foi possível falar com a Focus NFe agora.' };
    }
  }

  // ---------------------------------------------------------------------------------------------------

  private callContext(ctx: ProviderContext): CallContext {
    const apiKey = ctx.credential?.apiKey;
    if (typeof apiKey !== 'string' || apiKey.length === 0) throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED');
    let baseUrl: string;
    if (ctx.environment === 'simulacao') {
      if (this.simulatorUrl === null) {
        throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED', {
          message: 'O ambiente de simulação está desligado (FISCAL_SIMULATOR=off). Conecte a Focus NFe em homologação ou produção.',
        });
      }
      baseUrl = this.simulatorUrl;
    } else if (ctx.environment === 'producao') {
      baseUrl = FOCUS_PRODUCTION_URL;
    } else if (ctx.environment === 'homologacao') {
      baseUrl = FOCUS_HOMOLOGATION_URL;
    } else {
      // FIX-O2: ambiente desconhecido nunca vira homologação calado (falha fechado, nada sai).
      throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED', {
        message: 'O ambiente fiscal da empresa está inválido. Nada foi enviado; revise o ambiente em Configurações fiscais.',
      });
    }
    if (ctx.credential.baseUrl !== undefined && ctx.credential.baseUrl !== '') {
      if (originOf(ctx.credential.baseUrl) !== baseUrl) {
        throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED', {
          message: 'A conexão da Focus NFe aponta para outro ambiente que o da nota. Nada foi enviado; revise a conexão em Configurações fiscais.',
        });
      }
    }
    return { ctx, credential: { apiKey, baseUrl } };
  }

  private async exchange(call: CallContext, request: FocusExchangeRequest): Promise<FocusExchangeResponse> {
    try {
      return await this.client.exchange(call.credential, request);
    } catch (error) {
      throw convertError(error);
    }
  }

  private async download(call: CallContext, path: string, accept: 'application/xml' | 'application/pdf'): Promise<Uint8Array> {
    try {
      return await this.client.download(call.credential, path, accept);
    } catch (error) {
      throw convertError(error);
    }
  }

  private async downloadText(call: CallContext, path: string): Promise<string> {
    return Buffer.from(await this.download(call, path, 'application/xml')).toString('utf8');
  }

  private consultRaw(call: CallContext, type: DocumentKind, reference: string): Promise<FocusExchangeResponse> {
    return this.exchange(call, {
      method: 'GET',
      path: `/v2/${PATH_BY_KIND[type]}/${encodeURIComponent(reference)}`,
      ...(type === 'nfe' || type === 'nfce' ? { query: { completa: '1' } } : {}),
    });
  }

  /**
   * NF-e/NFC-e cancelada sem `numero_protocolo` no corpo: lê o protocolo do EVENTO no XML do cancelamento
   * que a própria Focus guarda. Sem XML legível, o corpo segue sem protocolo (`cancelamento_pendente`).
   */
  private async withCancellationProtocol(call: CallContext, type: DocumentKind, response: FocusExchangeResponse): Promise<FocusExchangeResponse> {
    const payload = response.payload;
    if (payload.status !== 'cancelado' || text(payload.numero_protocolo) !== undefined) return response;
    if (type !== 'nfe' && type !== 'nfce') return response;
    const path = text(payload.caminho_xml_cancelamento);
    if (!path) return response;
    let xml: string;
    try {
      xml = await this.downloadText(call, path);
    } catch {
      // FIX-O2: o cancelamento já foi aceito; sem o XML do evento não há protocolo → `cancelamento_pendente`
      // (a reconsulta conclui). Nunca vira erro de quem cancelou.
      return response;
    }
    const proof = eventProtocolFromXml(xml, '110111');
    if (!proof) return response;
    return {
      ...response,
      payload: {
        ...payload,
        numero_protocolo: proof.protocol,
        ...(proof.registeredAt ? { data_evento_cancelamento: proof.registeredAt } : {}),
      },
    };
  }

  private cancelProtocolOf(outcome: ProviderOutcome): { protocol?: string } {
    const protocol = text(outcome.raw.numero_protocolo);
    return protocol ? { protocol } : {};
  }

  private async documentStatus(ctx: ProviderContext, req: { type: DocumentKind; reference: string }): Promise<CanonicalFiscalStatus> {
    try {
      return (await this.consult(ctx, req)).status;
    } catch {
      return 'situacao_incerta';
    }
  }

  private throwIfCredentialRejected(response: FocusExchangeResponse): void {
    if (response.httpStatus === 401) throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
  }

  private throwIfNotFound(response: FocusExchangeResponse): void {
    this.throwIfCredentialRejected(response);
    if (response.httpStatus === 404) throw invalid('A Focus NFe não encontrou nota com esta referência.');
    if (response.httpStatus < 200 || response.httpStatus >= 300) {
      throw invalid(`A Focus NFe recusou a consulta: ${errorMessage(response.payload).message}`);
    }
  }

  /** Pedido recusado na validação da Focus (400/403/415/422 com `codigo`) ou resposta sem sentido. */
  private requestRejection(response: FocusExchangeResponse, raw: Record<string, unknown>): ProviderEventOutcome {
    this.throwIfCredentialRejected(response);
    const codigo = text(response.payload.codigo);
    if ([400, 403, 404, 415, 422].includes(response.httpStatus) && codigo !== undefined) {
      return { status: 'rejeitado', rejection: rejection(codigo, text(response.payload.mensagem) ?? 'Pedido recusado pela Focus NFe.'), raw };
    }
    return { status: 'situacao_incerta', raw };
  }

  private outcome(call: CallContext, type: DocumentKind, response: FocusExchangeResponse): ProviderOutcome {
    if (response.httpStatus === 401) throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    const environment: FiscalEnvironment = call.ctx.environment;
    const authority = authorityFor(type, environment);
    assertEnvironmentAuthority(environment, authority);
    const payload = response.payload;
    const mapped = mapProviderStatus('focus_nfe', type, payload, response.httpStatus, environment);
    const protocolBlock = record(payload.protocolo_nota_fiscal);
    const accessKey = text(payload.chave_nfe)?.replace(/^NFe/u, '');
    const protocol = text(payload.protocolo) ?? text(protocolBlock?.numero_protocolo);
    const authorizedAt = text(protocolBlock?.data_recebimento) ?? (type === 'nfse' || type === 'nfse_nacional' ? text(payload.data_emissao) : undefined);
    const fields: Partial<ProviderOutcome> = {};
    if (accessKey) fields.accessKey = accessKey;
    const number = text(payload.numero);
    if (number) fields.number = number;
    const series = text(payload.serie);
    if (series) fields.series = series;
    const verificationCode = text(payload.codigo_verificacao);
    if (verificationCode) fields.verificationCode = verificationCode;
    if (protocol) fields.protocol = protocol;
    if (mapped.status === 'autorizada' && authorizedAt) fields.authorizedAt = authorizedAt;
    return {
      status: mapped.status,
      providerStatus: typeof payload.status === 'string' ? payload.status.slice(0, 100) : `http_${response.httpStatus}`,
      httpStatus: response.httpStatus,
      authority,
      environment,
      ...fields,
      ...(mapped.rejection ? { rejection: mapped.rejection } : {}),
      raw: rawOf(payload),
    };
  }
}

function receivedSummary(item: Record<string, unknown>): ReceivedSummary | null {
  const accessKey = text(item.chave_nfe)?.replace(/^NFe/u, '');
  if (!accessKey || !isValidAccessKey(accessKey)) return null;
  const situacao = text(item.situacao);
  const status: ReceivedSummary['status'] = situacao === 'autorizada' || situacao === 'cancelada' || situacao === 'denegada' ? situacao : 'desconhecida';
  const manifestationText = text(item.manifestacao_destinatario);
  const manifestation = manifestationText !== undefined && (MANIFEST_KINDS as readonly string[]).includes(manifestationText)
    ? (manifestationText as ManifestKind)
    : null;
  let totalCents: number | null = null;
  const total = text(item.valor_total);
  if (total !== undefined) {
    try {
      totalCents = decimalStringToCents(total);
    } catch {
      totalCents = null;
    }
  }
  const version = text(item.versao);
  return {
    accessKey,
    // FIX-O2: sem `documento_emitente`, o CNPJ/CPF do emitente vem da própria chave (posições 7 a 20, já conferida).
    issuerCnpj: text(item.documento_emitente) ?? accessKey.slice(6, 20),
    issuerName: text(item.nome_emitente) ?? null,
    issuedAt: text(item.data_emissao) ?? null,
    totalCents,
    status,
    manifestation,
    providerVersion: version !== undefined && /^\d{1,20}$/u.test(version) ? version : null,
  };
}

/** Variáveis da junção de ambiente (ver `focus-simulator-env.ts`). */
export interface FocusAdapterEnv {
  NODE_ENV: string;
  FISCAL_SIMULATOR: 'off' | 'on';
  FOCUS_NFE_SIMULATOR_URL: string;
  FOCUS_NFE_WEBHOOK_AUTH?: string | undefined;
  FOCUS_NFE_WEBHOOK_HEADER?: string | undefined;
}

/** Fábrica para o registro de provedores (`fiscal/providers/registry.ts`, junção D2/D3). */
export function createFocusProviderAdapter(env: FocusAdapterEnv, options: Pick<FocusProviderAdapterOptions, 'fetch' | 'now'> = {}): FocusProviderAdapter {
  const simulatorOn = env.FISCAL_SIMULATOR === 'on';
  if (simulatorOn && env.NODE_ENV === 'production') {
    throw new Error('FISCAL_SIMULATOR_FORBIDDEN_IN_PRODUCTION: em produção a emissão de notas nunca usa o simulador.');
  }
  return new FocusProviderAdapter({
    ...options,
    nodeEnv: env.NODE_ENV,
    simulatorUrl: simulatorOn ? env.FOCUS_NFE_SIMULATOR_URL : null,
    webhook: env.FOCUS_NFE_WEBHOOK_AUTH
      ? { authorization: env.FOCUS_NFE_WEBHOOK_AUTH, ...(env.FOCUS_NFE_WEBHOOK_HEADER ? { headerName: env.FOCUS_NFE_WEBHOOK_HEADER } : {}) }
      : null,
  });
}
