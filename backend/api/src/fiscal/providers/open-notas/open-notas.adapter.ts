/**
 * F4-D3: adaptador do `open_notas_br` atrás da porta `FiscalProviderClientV2` — contrato v1 (API 0.7.0,
 * `/v1/emissoes`), SÓ NFS-e Nacional. F4-D3b (DEC-69): o emissor principal de todos os modelos é o adaptador do
 * contrato v2 (`v2/client.ts`, padrão `OPEN_NOTAS_BR_CONTRACT=2`); este fica para `OPEN_NOTAS_BR_CONTRACT=1` até o
 * `open_notas_br` publicar o `/v2`.
 *
 * Contrato: `openapi.json` do open_notas_br 0.7.0, commit a8d5f96e (ver `OPEN_NOTAS_CONTRACT`):
 *   POST /v1/emissoes                         X-API-Key, Idempotency-Key = referência do DZ23
 *        201 nova · 200 a mesma chave já processada (`ja_existia`) · 409 a chave com outro corpo
 *        422 recusa antes de transmitir (configuração, certificado, município não aderente)
 *        502 erro da SEFIN (`tipo`, `mensagens`, `pode_ter_sido_processada`)
 *   GET  /v1/emissoes?limite&deslocamento     lista (mais recentes primeiro) — não há busca pela chave
 *   GET  /v1/emissoes/{id}                    detalhe com o XML autorizado
 *   POST /v1/emissoes/{id}/reconciliar        pergunta à SEFIN pela DPS de uma fatura em `processing`
 *   POST /v1/emissoes/{id}/cancelamento       { c_motivo, x_motivo } → { status, chave, data_processamento }
 *   GET  /v1/emissoes/{id}/danfse             PDF
 *   GET  /v1/health · GET /v1/me              saúde (sem chave) · o próprio tenant (valida a chave)
 *
 * Regras:
 *  - a referência do DZ23 é a `Idempotency-Key`: reenvio devolve a mesma nota; o `open_notas_br` NÃO
 *    reprocessa uma chave que já falhou (devolve o estado salvo) — a D4 gera referência nova para tentar
 *    de novo depois de rejeição/erro (anotado no relatório);
 *  - a consulta acha a fatura pela chave varrendo a lista (o 0.7.0 não filtra); não achada → incerta
 *    (pode estar em voo), nunca "não emitida";
 *  - fatura em `processing` é reconciliada pela DPS antes de qualquer reenvio;
 *  - timeout e conexão caída depois de conectar = pode ter emitido (`ProviderError` da D1);
 *  - o simulador só em loopback e só com ambiente `simulacao`; o modo real nunca com `simulacao`;
 *  - a chave de API vem do contexto (cifrada por empresa em `integration_connections`), vai só no
 *    cabeçalho e nunca em `raw`, erro ou log.
 */
import {
  OPEN_NOTAS_PATHS,
  OpenNotasDocumentError,
  certificateCnpjMatch,
  invoiceIdFrom,
  mapOpenNotasSefinError,
  mapOpenNotasStatus,
  openNotasEnvironment,
  problemDetail,
  sanitizeOpenNotasPayload,
  toOpenNotasCancellation,
  toOpenNotasEmission,
  type OpenNotasMapped,
} from './open-notas.mapper.js';
import { removeOpenNotasCertificate, uploadOpenNotasCertificate } from './certificates.js';
import { normalizeOpenNotasBaseUrl, type OpenNotasMode } from './open-notas.config.js';
import { ProviderError } from '../provider-errors.js';
import { assertEnvironmentAuthority, authorityFor } from '../status-mapping.js';
import type {
  CanonicalFiscalStatus,
  DocumentKind,
  FiscalProviderClientV2,
  ProviderCapabilities,
  ProviderCertificateReceipt,
  ProviderCertificateUpload,
  ProviderContext,
  ProviderDocument,
  ProviderEventOutcome,
  ProviderHealth,
  ProviderOutcome,
  ProviderWebhookNotice,
  ReceivedSummary,
} from '../fiscal-provider.port.js';

/** Prazo de cada chamada (o mesmo da Focus): a emissão no open_notas_br é síncrona com a SEFIN. */
export const OPEN_NOTAS_TIMEOUT_MS = 15_000;
/** Corpo JSON máximo (o detalhe traz o XML autorizado). */
const MAX_JSON_BYTES = 1024 * 1024;
/** DANFSe em PDF. */
const MAX_PDF_BYTES = 5 * 1024 * 1024;
/** Página da lista (máximo do 0.7.0) e páginas varridas na consulta pela referência. */
const LIST_PAGE_SIZE = 200;
const DEFAULT_MAX_CONSULT_PAGES = 25;
const REFERENCE_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/u;

/** Erros de rede em que o pedido com certeza não saiu (mesma lista do cliente da Focus). */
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

export interface OpenNotasAdapterOptions {
  mode: Exclude<OpenNotasMode, 'none'>;
  baseUrl: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Só para medir latência e carimbar a saúde; nunca decide estado de nota. */
  now?: () => Date;
  maxConsultPages?: number;
}

type HttpResult = { status: number; bytes: Buffer; contentType: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(bytes: Buffer): Record<string, unknown> | null {
  if (bytes.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** JSON de qualquer forma (lista ou objeto); ilegível → null. */
function parseJsonValue(bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown;
  } catch {
    return null;
  }
}

function capabilityUnavailable(what: string): ProviderError {
  return new ProviderError('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', {
    message: `O emissor do DZ23 só emite, consulta e cancela NFS-e Nacional; ${what} não está disponível nele. Nada foi enviado.`,
  });
}

function rejected(message: string): ProviderError {
  return new ProviderError('FISCAL_PROVIDER_REJECTED', { message });
}

class ResponseTooLarge extends Error {}

export class OpenNotasAdapter implements FiscalProviderClientV2 {
  readonly id = 'open_notas_br' as const;
  private readonly mode: Exclude<OpenNotasMode, 'none'>;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly maxConsultPages: number;

  constructor(options: OpenNotasAdapterOptions) {
    if (options.mode !== 'simulador' && options.mode !== 'real') throw new Error('OPEN_NOTAS_BR_MODE_INVALID');
    this.mode = options.mode;
    this.baseUrl = normalizeOpenNotasBaseUrl(options.baseUrl, options.mode === 'simulador' ? 'loopback' : 'private_or_tls');
    this.timeoutMs = options.timeoutMs ?? OPEN_NOTAS_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date());
    this.maxConsultPages = options.maxConsultPages ?? DEFAULT_MAX_CONSULT_PAGES;
  }

  capabilities(): ProviderCapabilities {
    return {
      documentTypes: ['nfse_nacional'],
      cancel: true,
      correctionLetter: false,
      voidNumbers: false,
      manifest: false,
      receivedDistribution: false,
      contingency: 'nenhuma',
      // O open_notas_br assina avisos, mas o formato não foi conferido nesta tarefa: o DZ23 reconsulta.
      webhook: false,
      // F4-D1b: o mesmo, por modelo (contrato v1; o v2 multi-modelo chega na D3b).
      byModel: {
        nfse_nacional: { events: ['cancelamento'], voidNumbers: { available: false, until: null }, received: false, contingency: [], pdf: true },
      },
    };
  }

  async issue(ctx: ProviderContext, req: { type: DocumentKind; reference: string; document: ProviderDocument }): Promise<ProviderOutcome> {
    this.guard(ctx, req.type);
    const reference = this.checkedReference(req.reference);
    let body;
    try {
      body = toOpenNotasEmission(req.document, ctx.environment);
    } catch (error) {
      if (error instanceof OpenNotasDocumentError) throw rejected(`${error.message}. Nada foi enviado ao provedor.`);
      throw error;
    }
    // FIX-O2: o corpo do 0.7.0 não leva o CNPJ do prestador (o provedor emite pelo tenant da chave). Antes de
    // transmitir, a chave tem de ser da empresa: certificado A1 ativo com a raiz do CNPJ do emitente.
    await this.assertCredentialBelongsToEmitter(ctx);
    const response = await this.request(ctx, 'POST', OPEN_NOTAS_PATHS.emissions, { body, idempotencyKey: reference });
    const json = parseJson(response.bytes) ?? {};

    if (response.status === 200 || response.status === 201) {
      // A resposta tem de ser da mesma chave; outra chave = resposta que não é deste pedido.
      if (json.idempotency_key !== reference) return this.outcome(ctx, { status: 'situacao_incerta' }, json, response.status, 'chave_divergente');
      return this.outcome(ctx, mapOpenNotasStatus(json, response.status, ctx.environment, ctx.emitterCnpj), json, response.status);
    }
    if (response.status === 409) {
      // Já existe fatura com esta referência e outro corpo: pode estar autorizada. Nunca "nova nota".
      return this.outcome(ctx, { status: 'situacao_incerta' }, json, 409, 'idempotency_conflict');
    }
    if (response.status === 422) {
      throw rejected(`O emissor do DZ23 recusou antes de transmitir à SEFIN: ${problemDetail(json) ?? 'dados ou configuração fiscal inválidos'}. Corrija e emita com uma nova referência.`);
    }
    if (response.status === 502 && typeof json.tipo === 'string') {
      return this.outcome(ctx, mapOpenNotasSefinError(json), json, 502, `sefin_${json.tipo}`);
    }
    this.throwForTransportStatus(response.status, 'emissão');
    // 500 e outros: o pedido chegou e pode ter emitido.
    return this.outcome(ctx, { status: 'situacao_incerta' }, json, response.status, `http_${response.status}`);
  }

  async consult(ctx: ProviderContext, req: { type: DocumentKind; reference: string }): Promise<ProviderOutcome> {
    this.guard(ctx, req.type);
    const reference = this.checkedReference(req.reference);
    const found = await this.findInvoice(ctx, reference);
    if (!found) return this.outcome(ctx, { status: 'situacao_incerta' }, {}, 404, 'nao_localizada');
    if (found.status === 'processing') {
      const id = invoiceIdFrom(found);
      if (id) {
        const reconciled = await this.request(ctx, 'POST', OPEN_NOTAS_PATHS.reconcile(id), {});
        const json = parseJson(reconciled.bytes);
        if (reconciled.status === 200 && json) return this.outcome(ctx, mapOpenNotasStatus(json, 200, ctx.environment, ctx.emitterCnpj), json, 200);
        if (reconciled.status !== 409 && reconciled.status !== 422) {
          this.throwForTransportStatus(reconciled.status, 'reconciliação');
          // FIX-O2: erro da reconciliação nunca devolve o estado antigo calado.
          if (reconciled.status === 502 && json && typeof json.tipo === 'string') {
            const sefin = mapOpenNotasSefinError(json);
            // `erro_envio` aqui quer dizer "não deu para perguntar à SEFIN": a nota segue em processamento (nunca
            // "não enviada", que liberaria um reenvio de algo que pode ter sido emitido).
            const status = sefin.status === 'erro_envio' ? { status: 'processando' as const } : sefin;
            return this.outcome(ctx, status, json, 502, `reconciliacao_${json.tipo}`.slice(0, 100));
          }
          if (reconciled.status >= 500) {
            return this.outcome(ctx, { status: 'situacao_incerta' }, json ?? {}, reconciled.status, `reconciliacao_http_${reconciled.status}`);
          }
        }
      }
    }
    return this.outcome(ctx, mapOpenNotasStatus(found, 200, ctx.environment, ctx.emitterCnpj), found, 200);
  }

  async cancel(
    ctx: ProviderContext,
    req: { type: DocumentKind; reference: string; justification: string },
  ): Promise<ProviderEventOutcome & { documentStatus: CanonicalFiscalStatus }> {
    this.guard(ctx, req.type);
    const reference = this.checkedReference(req.reference);
    let body;
    try {
      body = toOpenNotasCancellation(req.justification);
    } catch (error) {
      if (error instanceof OpenNotasDocumentError) throw rejected(`${error.message}. Nada foi enviado ao provedor.`);
      throw error;
    }
    const found = await this.findInvoice(ctx, reference);
    if (!found) {
      return { status: 'rejeitado', documentStatus: 'situacao_incerta', rejection: { code: 'nao_localizada', message: 'A nota não foi localizada no emissor do DZ23 com esta referência; nada foi cancelado.' }, raw: {} };
    }
    const current = mapOpenNotasStatus(found, 200, ctx.environment, ctx.emitterCnpj).status;
    const id = invoiceIdFrom(found);
    if (!id) return { status: 'situacao_incerta', documentStatus: current, raw: sanitizeOpenNotasPayload(found) };

    const response = await this.request(ctx, 'POST', OPEN_NOTAS_PATHS.cancel(id), { body });
    const json = parseJson(response.bytes) ?? {};
    const raw = sanitizeOpenNotasPayload(json);

    if (response.status === 200) {
      const after = mapOpenNotasStatus({ ...found, status: json.status, chave: json.chave }, 200, ctx.environment, ctx.emitterCnpj);
      const processedAt = typeof json.data_processamento === 'string' && !Number.isNaN(Date.parse(json.data_processamento)) ? json.data_processamento : undefined;
      // NFS-e Nacional não tem número de protocolo (`nProt`): a prova do evento 101101 é a SEFIN ter
      // processado (data de processamento) e a fatura ter virado `cancelled` com a chave da nota.
      if (after.status === 'cancelada' && processedAt !== undefined) {
        return { status: 'registrado', documentStatus: 'cancelada', sequence: 1, registeredAt: processedAt, raw };
      }
      return { status: 'situacao_incerta', documentStatus: 'cancelamento_pendente', raw };
    }
    if (response.status === 404 || response.status === 409 || response.status === 422) {
      return {
        status: 'rejeitado',
        documentStatus: current,
        rejection: { code: `http_${response.status}`, message: problemDetail(json) ?? 'O emissor do DZ23 recusou o cancelamento.' },
        raw,
      };
    }
    if (response.status === 502 && typeof json.tipo === 'string') {
      const sefin = mapOpenNotasSefinError(json);
      if (sefin.status === 'rejeitada') return { status: 'rejeitado', documentStatus: current, ...(sefin.rejection ? { rejection: sefin.rejection } : {}), raw };
      if (sefin.status === 'erro_envio') throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE', { message: 'A SEFIN Nacional não processou o cancelamento (indisponível). Nada foi cancelado; tente de novo em alguns minutos.' });
      return { status: 'situacao_incerta', documentStatus: 'cancelamento_pendente', raw };
    }
    this.throwForTransportStatus(response.status, 'cancelamento');
    return { status: 'situacao_incerta', documentStatus: 'cancelamento_pendente', raw };
  }

  async correctionLetter(): Promise<ProviderEventOutcome> {
    throw capabilityUnavailable('carta de correção');
  }

  async voidNumbers(): Promise<ProviderEventOutcome> {
    throw capabilityUnavailable('inutilização de numeração');
  }

  async downloadXml(
    ctx: ProviderContext,
    req: { type: DocumentKind; reference: string; event?: { kind: string; sequence: number } },
  ): Promise<Uint8Array> {
    this.guard(ctx, req.type);
    if (req.event) throw capabilityUnavailable('o XML de evento (o emissor do DZ23 não expõe essa rota)');
    const id = await this.requireInvoiceId(ctx, this.checkedReference(req.reference));
    const response = await this.request(ctx, 'GET', OPEN_NOTAS_PATHS.emission(id), {});
    this.throwForTransportStatus(response.status, 'download do XML');
    const json = parseJson(response.bytes);
    const xml = json && typeof json.xml_autorizado === 'string' ? json.xml_autorizado : '';
    if (response.status !== 200 || !xml.trimStart().startsWith('<')) throw rejected('A nota ainda não tem XML autorizado no emissor do DZ23.');
    return new Uint8Array(Buffer.from(xml, 'utf8'));
  }

  async downloadPdf(ctx: ProviderContext, req: { type: DocumentKind; reference: string }): Promise<Uint8Array> {
    this.guard(ctx, req.type);
    const id = await this.requireInvoiceId(ctx, this.checkedReference(req.reference));
    const response = await this.request(ctx, 'GET', OPEN_NOTAS_PATHS.danfse(id), { accept: 'application/pdf', maxBytes: MAX_PDF_BYTES });
    this.throwForTransportStatus(response.status, 'download do DANFSe');
    if (response.status !== 200 || response.bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw rejected('O DANFSe não está disponível para esta nota no emissor do DZ23.');
    }
    return new Uint8Array(response.bytes);
  }

  async listReceived(): Promise<{ items: ReceivedSummary[]; nextCursor: string | null }> {
    throw capabilityUnavailable('a captura de notas recebidas');
  }

  async manifest(): Promise<ProviderEventOutcome> {
    throw capabilityUnavailable('a manifestação do destinatário');
  }

  /** F4-D5 (junção da D6, ONB-072): A1 para o cofre do open_notas_br (`POST /v1/me/certificados`). */
  async uploadCertificate(ctx: ProviderContext, req: ProviderCertificateUpload): Promise<ProviderCertificateReceipt> {
    this.guard(ctx, 'nfse_nacional');
    return uploadOpenNotasCertificate(
      { baseUrl: this.baseUrl, fetch: this.fetchImpl, timeoutMs: this.timeoutMs },
      { apiKey: ctx.credential.apiKey, ...(ctx.requestId ? { requestId: ctx.requestId } : {}) },
      req,
    );
  }

  /** F4-PEND-SRV (item 1): apaga o A1 no cofre do open_notas_br (`DELETE /v1/me/certificados/{id}`). */
  async removeCertificate(ctx: ProviderContext, req: { providerCertificateRef: string | null; sha256Fingerprint: string }): Promise<{ removed: boolean }> {
    this.guard(ctx, 'nfse_nacional');
    return removeOpenNotasCertificate(
      { baseUrl: this.baseUrl, fetch: this.fetchImpl, timeoutMs: this.timeoutMs },
      { apiKey: ctx.credential.apiKey, ...(ctx.requestId ? { requestId: ctx.requestId } : {}) },
      req,
    );
  }

  verifyWebhook(): ProviderWebhookNotice {
    throw capabilityUnavailable('o aviso (webhook)');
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
      if (!ctx.credential.apiKey) return report('nao_configurado', 'NFS-e Nacional (piloto) pronta, aguardando a chave do emissor do DZ23 da empresa.', false);
      this.guard(ctx, 'nfse_nacional');
      const health = await this.request(null, 'GET', OPEN_NOTAS_PATHS.health, {});
      const body = parseJson(health.bytes);
      if (health.status !== 200 || !body) return report('falha', 'O emissor do DZ23 não está pronto.');
      const me = await this.request(ctx, 'GET', OPEN_NOTAS_PATHS.me, {});
      if (me.status === 401 || me.status === 403) return report('falha', 'O emissor do DZ23 recusou a chave da empresa.');
      if (me.status !== 200) return report('falha', 'O emissor do DZ23 não confirmou a empresa.');
      return body.status === 'ok'
        ? report('ok', this.mode === 'simulador' ? 'Simulador da NFS-e Nacional respondendo (sem valor fiscal).' : 'Emissor do DZ23 respondendo.')
        : report('degradado', 'O emissor do DZ23 responde com alguma dependência fora do ar.');
    } catch {
      return report('falha', 'O emissor do DZ23 não respondeu.');
    }
  }

  // -------------------------------------------------------------------------------------------

  /** Modelo, credencial e ambiente antes de qualquer chamada. */
  private guard(ctx: ProviderContext, type: DocumentKind): void {
    if (type !== 'nfse_nacional') throw capabilityUnavailable(`o modelo "${type}"`);
    assertEnvironmentAuthority(ctx.environment, this.mode === 'simulador' ? 'simulador' : 'sefin_nacional');
    if (!ctx.credential.apiKey) throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED');
  }

  /** FIX-O2: a chave é desta empresa? (certificado A1 ativo com a raiz do CNPJ do emitente). Nada sai se não for. */
  private async assertCredentialBelongsToEmitter(ctx: ProviderContext): Promise<void> {
    const response = await this.request(ctx, 'GET', OPEN_NOTAS_PATHS.certificates, {});
    this.throwForTransportStatus(response.status, 'conferência do certificado');
    const match = certificateCnpjMatch(response.status === 200 ? parseJsonValue(response.bytes) : null, ctx.emitterCnpj);
    if (match === 'other') {
      throw rejected('A chave do emissor do DZ23 desta conexão é de outra empresa (o certificado A1 dela tem outra raiz de CNPJ). Nada foi enviado; conecte a chave da própria empresa em Configurações fiscais.');
    }
    if (match === 'none') {
      throw rejected('O emissor do DZ23 não mostrou um certificado A1 ativo com o CNPJ desta empresa. Nada foi enviado; envie o certificado da empresa e tente de novo.');
    }
  }

  private checkedReference(reference: string): string {
    if (typeof reference !== 'string' || !REFERENCE_PATTERN.test(reference)) throw rejected('Referência da nota inválida para o emissor do DZ23 (8 a 128 caracteres). Nada foi enviado.');
    return reference;
  }

  private outcome(ctx: ProviderContext, mapped: OpenNotasMapped | Pick<ProviderOutcome, 'status' | 'rejection'>, json: Record<string, unknown>, httpStatus: number, providerStatus?: string): ProviderOutcome {
    const raw = sanitizeOpenNotasPayload(json);
    const outcome: ProviderOutcome = {
      status: mapped.status,
      providerStatus: (providerStatus ?? (typeof json.status === 'string' ? json.status : `http_${httpStatus}`)).slice(0, 100),
      httpStatus,
      authority: authorityFor('nfse_nacional', ctx.environment),
      environment: ctx.environment,
      raw,
    };
    const full = mapped as OpenNotasMapped;
    if (full.rejection) outcome.rejection = full.rejection;
    if (full.accessKey) outcome.accessKey = full.accessKey;
    if (full.number) outcome.number = full.number;
    if (full.verificationCode) outcome.verificationCode = full.verificationCode;
    if (full.authorizedAt) outcome.authorizedAt = full.authorizedAt;
    assertEnvironmentAuthority(outcome.environment, outcome.authority);
    return outcome;
  }

  /** Estados que dizem "não saiu/não processou" ou "credencial"; o resto segue para quem chamou. */
  private throwForTransportStatus(status: number, what: string): void {
    if (status === 401 || status === 403) throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    if (status === 429 || status === 503) {
      throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE', { message: `O emissor do DZ23 está ocupado ou com a SEFIN fora do ar (${what}). O pedido não foi processado; tente de novo em alguns minutos.` });
    }
    if (status === 404 || status === 405) {
      throw rejected(`O emissor do DZ23 não reconheceu a rota de ${what} ou a nota. Confira o endereço do serviço (OPEN_NOTAS_BR_BASE_URL).`);
    }
  }

  private async requireInvoiceId(ctx: ProviderContext, reference: string): Promise<string> {
    const found = await this.findInvoice(ctx, reference);
    const id = found ? invoiceIdFrom(found) : undefined;
    if (!id) throw rejected('A nota não foi localizada no emissor do DZ23 com esta referência.');
    return id;
  }

  /** O 0.7.0 não busca pela chave: varre a lista (mais recentes primeiro) até achar ou acabar. */
  private async findInvoice(ctx: ProviderContext, reference: string): Promise<Record<string, unknown> | null> {
    for (let page = 0; page < this.maxConsultPages; page += 1) {
      const path = `${OPEN_NOTAS_PATHS.emissions}?limite=${LIST_PAGE_SIZE}&deslocamento=${page * LIST_PAGE_SIZE}`;
      const response = await this.request(ctx, 'GET', path, {});
      this.throwForTransportStatus(response.status, 'consulta');
      if (response.status !== 200) throw new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST', { message: 'O emissor do DZ23 respondeu a consulta com erro. O DZ23 tenta de novo antes de qualquer reenvio.' });
      let items: unknown;
      try {
        items = JSON.parse(response.bytes.toString('utf8'));
      } catch {
        items = null;
      }
      if (!Array.isArray(items)) throw new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST', { message: 'O emissor do DZ23 devolveu uma lista ilegível. O DZ23 tenta de novo antes de qualquer reenvio.' });
      const match = items.find((item) => isRecord(item) && item.idempotency_key === reference);
      if (isRecord(match)) return match;
      if (items.length < LIST_PAGE_SIZE) return null;
    }
    return null;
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
        return { status: response.status, bytes, contentType: response.headers.get('content-type') ?? '' };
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

/**
 * Validação da chave ao conectar a empresa (junção: `integration-provider.registry.ts`, provedor
 * `open_notas_br`): `GET /v1/me` — o próprio tenant, sem nota, sem dado de cliente, sem custo — e (FIX-O2)
 * `GET /v1/me/certificados`: certificado A1 ativo de OUTRA raiz de CNPJ → a chave é de outra empresa, recusada.
 * Sem certificado ainda (o A1 sobe depois, pela própria conexão) a chave entra; a emissão confere de novo e não
 * transmite sem certificado da empresa.
 */
export async function validateOpenNotasCredential(input: {
  mode: Exclude<OpenNotasMode, 'none'>;
  baseUrl: string;
  apiKey: string;
  /** CNPJ do estabelecimento/empresa que está conectando a chave. */
  expectedCnpj: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): Promise<Record<string, never>> {
  const apiKey = input.apiKey.trim();
  if (apiKey.length < 8 || apiKey.length > 512) throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
  const base = normalizeOpenNotasBaseUrl(input.baseUrl, input.mode === 'simulador' ? 'loopback' : 'private_or_tls');
  const get = async (path: string): Promise<{ status: number; bytes: Buffer }> => {
    let response: Response;
    try {
      response = await (input.fetch ?? globalThis.fetch)(new URL(`${base}${path}`), {
        method: 'GET',
        headers: { accept: 'application/json', 'x-api-key': apiKey },
        redirect: 'error',
        signal: AbortSignal.timeout(input.timeoutMs ?? 8_000),
      });
    } catch (error) {
      throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE', { cause: error });
    }
    let bytes: Buffer;
    try {
      bytes = await readWithLimit(response, MAX_JSON_BYTES);
    } catch (error) {
      throw new ProviderError(error instanceof ResponseTooLarge ? 'FISCAL_PROVIDER_RESPONSE_TOO_LARGE' : 'FISCAL_PROVIDER_UNREACHABLE', { cause: error });
    }
    if (response.status === 401 || response.status === 403) throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    if (response.status !== 200) throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    return { status: response.status, bytes };
  };
  await get(OPEN_NOTAS_PATHS.me);
  const certificates = await get(OPEN_NOTAS_PATHS.certificates);
  if (certificateCnpjMatch(parseJsonValue(certificates.bytes), input.expectedCnpj) === 'other') {
    throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED', {
      message: 'Esta chave do emissor do DZ23 é de outra empresa (o certificado A1 dela tem outra raiz de CNPJ). Use a chave da própria empresa.',
    });
  }
  return {};
}

export { openNotasEnvironment };
