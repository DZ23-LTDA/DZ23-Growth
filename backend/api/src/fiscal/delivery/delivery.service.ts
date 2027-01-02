/**
 * F4-G2: envio da nota autorizada ao cliente e ao contador (REQ-F4-016).
 *
 * `sendToCustomer` / `sendToAccountant` (`fiscal` editar): dentro da transação da empresa — trava curta por (nota, destinatário,
 * chave), reaproveita o envio já registrado (replay), confere a nota (autorizada, XML guardado, destinatário, e para o contador:
 * e-mail configurado e nota com valor fiscal), monta o e-mail com LINKS curtos assinados do XML e do PDF (nunca anexo), manda pelo
 * canal de e-mail da régua (conexão da empresa) e grava UMA linha só-inserção com o resultado. O mesmo envio nunca sai duas vezes:
 * a chave do canal é derivada do registro, então até uma queda entre "enviou" e "gravou" não duplica no provedor que aceita chave.
 *
 * `autoSend` (rotina `envio-fiscal`): só com a configuração ligada pelo dono (padrão DESLIGADA), só nota em PRODUÇÃO autorizada
 * depois de ligar, uma vez por (nota, destinatário). Espera o PDF por até 15 min.
 *
 * `openLink` (rota pública): confere a assinatura e o prazo e, no banco, que o envio existe, saiu, está no prazo e a nota segue
 * autorizada; devolve uma URL de armazenamento de 60 s. Qualquer falha é o mesmo 404 genérico.
 *
 * LGPD: o e-mail do destinatário nunca vai para log, trilha nem registro (só `m***@dominio` e o sha256 do endereço).
 */

import { createHash } from 'node:crypto';

import { FISCAL_MODEL_INFO } from '../../../../shared/src/fiscal-document-models.js';
import { channelErrorCode, normalizeEmail } from '../../dunning/channels/channel.port.js';
import { buildContentDisposition } from '../../storage/index.js';
import { deliveryLinkUrl, signDeliveryLink, verifyDeliveryLink } from './delivery-link.js';
import { buildDeliveryMessage, maskEmail } from './delivery-message.js';
import {
  AUTO_SENDER,
  DELIVERY_LINK_TTL_HOURS,
  DELIVERY_OPEN_TTL_SECONDS,
  FiscalDeliveryError,
} from './delivery.types.js';

import type { DunningChannelResolver } from '../../dunning/channels/channel.port.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { FiscalDeliveryBackend } from './delivery.repository.js';
import type {
  FiscalDelivery,
  FiscalDeliveryContext,
  FiscalDeliveryDocument, FiscalDeliveryFiles,
  FiscalDeliveryKind,
  FiscalDeliveryOutcome,
  FiscalDeliveryRow,
  FiscalDeliverySettings,
  FiscalDeliverySettingsInput,
  FiscalDeliveryStorage,
  FiscalDeliverySystemAudit,
  FiscalDeliveryTrigger,
} from './delivery.types.js';

export interface FiscalDeliveryLogger {
  error(payload: Record<string, unknown>, message: string): void;
  warn?(payload: Record<string, unknown>, message: string): void;
}

export interface FiscalDeliveryServiceDeps<Tx = unknown> {
  backend: FiscalDeliveryBackend<Tx>;
  /** Roteador de canais da régua (F3): o e-mail pela conexão da empresa (ou o simulador). */
  channels: DunningChannelResolver;
  storage: Pick<FiscalDeliveryStorage, 'createSignedDownloadUrl'>;
  /** Segredo do servidor (≥ 32 bytes) de que sai a chave de assinatura dos links. */
  linkSecret: string;
  /** Base pública da API (`API_PUBLIC_URL`): os links do e-mail apontam para `/api/public/fiscal/files/:token`. */
  publicBaseUrl: string;
  clock: { now(): Date };
  logger?: FiscalDeliveryLogger;
  linkTtlHours?: number;
}

export interface FiscalDeliveryResult {
  delivery: FiscalDelivery;
  /** true = a chave já tinha um envio registrado: nada foi mandado de novo. */
  replay: boolean;
}

export type FiscalDeliveryReport = { processed: number; failed: number; skipped: number };

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{16,128}$/u;
const AUTHORIZED = 'autorizada';
const EMPTY_HASH = createHash('sha256').update('').digest('hex');
const NO_RECIPIENT_MASK = '(sem e-mail)';

const sha256Hex = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

/** UUID estável por (empresa, nota, destinatário, chave): o mesmo pedido gera o mesmo registro e o mesmo link. */
function deterministicId(...parts: string[]): string {
  const hash = createHash('sha256').update(`dz23:fiscal-delivery|${parts.join('|')}`, 'utf8').digest();
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x40;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function toDeliveryView(row: FiscalDeliveryRow): FiscalDelivery {
  const { tenantId: _tenant, companyId: _company, idempotencyKey: _key, recipientHash: _hash, providerMessageId: _message, ...view } = row;
  return view;
}

function defaultSettings(establishmentId: string): FiscalDeliverySettings {
  return { establishmentId, autoSendCustomer: false, autoSendAccountant: false, accountantEmail: null, autoCustomerSince: null, autoAccountantSince: null, autoSince: null, updatedBy: null, updatedAt: null };
}

const earliest = (a: string | null, b: string | null): string | null => (a !== null && b !== null ? (a < b ? a : b) : (a ?? b));
const scopeOf = (ctx: FiscalScope): FiscalScope => ({ tenantId: ctx.tenantId, companyId: ctx.companyId });

type PreparedDelivery = { files: { xml: NonNullable<FiscalDeliveryFiles['xml']>; pdf: FiscalDeliveryFiles['pdf'] }; recipient: string; issuerName: string };
type Decided = { done: FiscalDeliveryResult } | { send: { id: string; document: FiscalDeliveryDocument; prepared: PreparedDelivery } };

export class FiscalDeliveryService<Tx = unknown> {
  constructor(private readonly deps: FiscalDeliveryServiceDeps<Tx>) {}

  private get repository() {
    return this.deps.backend.repository;
  }

  /* ------------------------------------------------ configuração ------------------------------------------------ */

  async getSettings(ctx: FiscalDeliveryContext, establishmentId: string): Promise<FiscalDeliverySettings> {
    return this.deps.backend.transaction(ctx, async (tx) => {
      if (!(await this.repository.establishment(tx, ctx, establishmentId))) throw new FiscalDeliveryError('FISCAL_DELIVERY_ESTABLISHMENT_NOT_FOUND');
      return (await this.repository.getSettings(tx, ctx, establishmentId)) ?? defaultSettings(establishmentId);
    });
  }

  /** `fiscal_setup` aprovar (a rota decide). O padrão é DESLIGADO; ligar de novo reinicia a data de corte daquele destinatário. */
  async putSettings(ctx: FiscalDeliveryContext, establishmentId: string, input: FiscalDeliverySettingsInput): Promise<FiscalDeliverySettings> {
    const email = input.accountantEmail === null ? null : normalizeEmail(input.accountantEmail);
    if (input.accountantEmail !== null && email === null) throw new FiscalDeliveryError('FISCAL_DELIVERY_SETTINGS_INVALID');
    if (input.autoSendAccountant && email === null) throw new FiscalDeliveryError('FISCAL_DELIVERY_SETTINGS_INVALID');
    return this.deps.backend.transaction(ctx, async (tx) => {
      if (!(await this.repository.establishment(tx, ctx, establishmentId))) throw new FiscalDeliveryError('FISCAL_DELIVERY_ESTABLISHMENT_NOT_FOUND');
      const previous = (await this.repository.getSettings(tx, scopeOf(ctx), establishmentId)) ?? defaultSettings(establishmentId);
      const now = this.deps.clock.now().toISOString();
      const customerSince = input.autoSendCustomer ? (previous.autoSendCustomer && previous.autoCustomerSince ? previous.autoCustomerSince : now) : null;
      const accountantSince = input.autoSendAccountant ? (previous.autoSendAccountant && previous.autoAccountantSince ? previous.autoAccountantSince : now) : null;
      const saved = await this.repository.putSettings(tx, scopeOf(ctx), {
        establishmentId, autoSendCustomer: input.autoSendCustomer, autoSendAccountant: input.autoSendAccountant, accountantEmail: email,
        autoCustomerSince: customerSince, autoAccountantSince: accountantSince, autoSince: earliest(customerSince, accountantSince), updatedBy: ctx.actorId, updatedAt: now,
      });
      await ctx.audit({
        action: 'fiscal.delivery_settings.updated', resource: 'fiscal_delivery_settings', recordId: establishmentId,
        summary: 'Envio automático da nota ao cliente e ao contador reconfigurado.',
        after: {
          autoSendCustomer: saved.autoSendCustomer, autoSendAccountant: saved.autoSendAccountant,
          accountantEmail: saved.accountantEmail === null ? null : maskEmail(saved.accountantEmail), autoSince: saved.autoSince,
        },
      }, tx);
      return saved;
    });
  }

  /* ------------------------------------------------ envio ------------------------------------------------ */

  sendToCustomer(ctx: FiscalDeliveryContext, documentId: string, options: { to?: string; idempotencyKey: string }): Promise<FiscalDeliveryResult> {
    return this.deliver(ctx, documentId, 'cliente', { ...options, trigger: 'manual' });
  }

  /** O e-mail do contador vem SEMPRE da configuração do estabelecimento (o pedido não escolhe destinatário). */
  sendToAccountant(ctx: FiscalDeliveryContext, documentId: string, options: { idempotencyKey: string }): Promise<FiscalDeliveryResult> {
    return this.deliver(ctx, documentId, 'contador', { idempotencyKey: options.idempotencyKey, trigger: 'manual' });
  }

  async listDeliveries(ctx: FiscalDeliveryContext, documentId: string): Promise<FiscalDelivery[]> {
    return this.deps.backend.transaction(ctx, async (tx) => {
      const document = await this.repository.findDocument(tx, ctx, documentId, ctx.ownOnly ? ctx.actorId : undefined);
      if (!document) throw new FiscalDeliveryError('FISCAL_DELIVERY_DOCUMENT_NOT_FOUND');
      return (await this.repository.listDeliveries(tx, ctx, document.id)).map(toDeliveryView);
    });
  }

  private async deliver(
    ctx: FiscalDeliveryContext, documentId: string, kind: FiscalDeliveryKind, options: { to?: string; idempotencyKey: string; trigger: FiscalDeliveryTrigger },
  ): Promise<FiscalDeliveryResult> {
    const { trigger, idempotencyKey } = options;
    if (trigger === 'manual' && !IDEMPOTENCY_KEY.test(idempotencyKey)) throw new FiscalDeliveryError('FISCAL_DELIVERY_IDEMPOTENCY_INVALID');
    const explicit = options.to === undefined ? null : normalizeEmail(options.to);
    if (options.to !== undefined && (explicit === null || kind === 'contador')) throw new FiscalDeliveryError('FISCAL_DELIVERY_RECIPIENT_INVALID');
    const scope = scopeOf(ctx);

    return this.deps.backend.transactionThen<Decided, FiscalDeliveryResult>(scope, async (tx, queue) => {
      const document = await this.repository.findDocument(tx, scope, documentId, ctx.ownOnly ? ctx.actorId : undefined);
      if (!document) throw new FiscalDeliveryError('FISCAL_DELIVERY_DOCUMENT_NOT_FOUND');
      // Fila por nota e destinatário (não só pela chave), até o resultado ser gravado: o envio manual e o automático da mesma nota ao mesmo
      // destinatário nunca passam juntos pela conferência abaixo (FIX-DS-B, B-03). O canal é chamado depois do COMMIT.
      await queue(`${document.id}:${kind}`);
      const existing = await this.repository.findDelivery(tx, scope, { documentId: document.id, kind, idempotencyKey });
      if (existing) {
        if (explicit !== null && sha256Hex(explicit.toLowerCase()) !== existing.recipientHash) throw new FiscalDeliveryError('FISCAL_DELIVERY_IDEMPOTENCY_CONFLICT');
        return { done: { delivery: toDeliveryView(existing), replay: true } };
      }
      // Automático: se um envio (manual ou automático) já SAIU a este destinatário, não manda de novo — vale o que saiu.
      if (trigger === 'automatico') {
        const sent = await this.repository.findSentDelivery(tx, scope, { documentId: document.id, kind });
        if (sent) return { done: { delivery: toDeliveryView(sent), replay: true } };
      }

      const id = deterministicId(scope.tenantId, scope.companyId, document.id, kind, idempotencyKey);
      try {
        return { send: { id, document, prepared: await this.prepare(tx, scope, document, kind, explicit) } };
      } catch (error) {
        // Envio automático sem e-mail do cliente: registra "não enviado" uma vez (a rotina não fica repetindo; a pessoa reenvia à mão).
        if (trigger === 'automatico' && error instanceof FiscalDeliveryError && error.code === 'FISCAL_DELIVERY_NO_RECIPIENT') {
          const row = this.row(ctx, scope, id, document, kind, trigger, idempotencyKey, {
            recipient: NO_RECIPIENT_MASK, recipientHash: EMPTY_HASH, outcome: 'nao_enviado', errorCode: error.code, channelProvider: null, providerMessageId: null,
            xmlFileId: null, pdfFileId: null, linkExpiresAt: null,
          });
          return { done: await this.record(ctx, tx, row) };
        }
        throw error;
      }
    }, async (decided) => {
      if ('done' in decided) return decided.done;
      const { id, document, prepared } = decided.send;

      const expiresAt = new Date(this.deps.clock.now().getTime() + (this.deps.linkTtlHours ?? DELIVERY_LINK_TTL_HOURS) * 3_600_000);
      const link = (file: 'xml' | 'pdf') => deliveryLinkUrl(this.deps.publicBaseUrl, signDeliveryLink(this.deps.linkSecret, {
        tenantId: scope.tenantId, companyId: scope.companyId, deliveryId: id, file, expiresAt: Math.floor(expiresAt.getTime() / 1000),
      }));
      const message = buildDeliveryMessage({
        environment: document.environment, modelLabel: modelLabel(document.type), number: document.number, series: document.series, issuerName: prepared.issuerName,
        valueCents: document.documentCents, links: { xml: link('xml'), pdf: prepared.files.pdf ? link('pdf') : null }, expiresAt, kind,
      });

      let outcome: FiscalDeliveryOutcome;
      let errorCode: string | null = null;
      let channelProvider: string | null = null;
      let providerMessageId: string | null = null;
      const resolution = await this.deps.channels.resolve(scope, 'email');
      if ('skip' in resolution) {
        outcome = 'nao_enviado';
        errorCode = `EMAIL_${resolution.skip.toUpperCase()}`;
      } else {
        channelProvider = resolution.channel.provider;
        try {
          const sent = await resolution.channel.send(scope, { to: prepared.recipient, subject: message.subject, body: message.body, idempotencyKey: `fiscal-delivery:${id}` });
          outcome = 'enviado';
          providerMessageId = sent.providerMessageId;
        } catch (error) {
          const failure = channelErrorCode(error);
          errorCode = failure.code;
          outcome = failure.kind === 'rejected' ? 'recusado' : failure.kind === 'uncertain' ? 'incerto' : 'nao_enviado';
        }
      }
      const delivered = outcome === 'enviado' || outcome === 'incerto';
      const row = this.row(ctx, scope, id, document, kind, trigger, idempotencyKey, {
        recipient: maskEmail(prepared.recipient), recipientHash: sha256Hex(prepared.recipient.toLowerCase()), outcome, errorCode, channelProvider, providerMessageId,
        xmlFileId: prepared.files.xml.id, pdfFileId: prepared.files.pdf?.id ?? null, linkExpiresAt: delivered ? expiresAt.toISOString() : null,
      });
      return this.deps.backend.transaction(scope, (tx) => this.record(ctx, tx, row));
    });
  }

  /** Confere a nota e resolve o destinatário; lança (nada é registrado) se o envio não pode sair. */
  private async prepare(tx: Tx, scope: FiscalScope, document: FiscalDeliveryDocument, kind: FiscalDeliveryKind, explicit: string | null): Promise<PreparedDelivery> {
    if (document.status !== AUTHORIZED) throw new FiscalDeliveryError('FISCAL_DELIVERY_NOT_AUTHORIZED');
    const files = await this.repository.storedFiles(tx, scope, document.id);
    if (!files.xml) throw new FiscalDeliveryError('FISCAL_DELIVERY_FILES_MISSING');
    let recipient: string;
    if (kind === 'contador') {
      const settings = await this.repository.getSettings(tx, scope, document.establishmentId);
      if (!settings?.accountantEmail) throw new FiscalDeliveryError('FISCAL_DELIVERY_ACCOUNTANT_NOT_CONFIGURED');
      if (document.environment !== 'producao') throw new FiscalDeliveryError('FISCAL_DELIVERY_NOT_LEGALLY_VALID');
      recipient = settings.accountantEmail;
    } else {
      const found = explicit ?? normalizeEmail(await this.repository.customerEmail(tx, scope, document.recipientPartyId, document.id));
      if (found === null) throw new FiscalDeliveryError('FISCAL_DELIVERY_NO_RECIPIENT');
      recipient = found;
    }
    const establishment = await this.repository.establishment(tx, scope, document.establishmentId);
    return { files: { xml: files.xml, pdf: files.pdf }, recipient, issuerName: establishment?.name ?? 'Emitente' };
  }

  private row(
    ctx: FiscalDeliveryContext, scope: FiscalScope, id: string, document: FiscalDeliveryDocument, kind: FiscalDeliveryKind, trigger: FiscalDeliveryTrigger, idempotencyKey: string,
    result: Pick<FiscalDeliveryRow, 'recipient' | 'recipientHash' | 'outcome' | 'errorCode' | 'channelProvider' | 'providerMessageId' | 'xmlFileId' | 'pdfFileId' | 'linkExpiresAt'>,
  ): FiscalDeliveryRow {
    return {
      id, tenantId: scope.tenantId, companyId: scope.companyId, documentId: document.id, establishmentId: document.establishmentId, recipientKind: kind, trigger,
      idempotencyKey, environment: document.environment, legallyValid: document.environment === 'producao', requestedBy: ctx.actorId,
      createdAt: this.deps.clock.now().toISOString(), ...result,
    };
  }

  /** Grava o registro (só-inserção), a trilha na mesma transação e o aviso de falha (sem e-mail). */
  private async record(ctx: FiscalDeliveryContext, tx: Tx, row: FiscalDeliveryRow): Promise<FiscalDeliveryResult> {
    const scope = { tenantId: row.tenantId, companyId: row.companyId };
    if (!(await this.repository.insertDelivery(tx, row))) {
      const concurrent = await this.repository.findDelivery(tx, scope, { documentId: row.documentId, kind: row.recipientKind, idempotencyKey: row.idempotencyKey });
      if (!concurrent) throw new FiscalDeliveryError('FISCAL_DELIVERY_IDEMPOTENCY_CONFLICT');
      return { delivery: toDeliveryView(concurrent), replay: true };
    }
    await ctx.audit({
      action: `fiscal.delivery.${row.outcome}`, resource: 'fiscal_document', recordId: row.documentId,
      summary: `Envio da nota fiscal (${row.recipientKind}, ${row.trigger}): ${row.outcome.replace('_', ' ')}.`,
      after: { deliveryId: row.id, recipientKind: row.recipientKind, recipient: row.recipient, trigger: row.trigger, outcome: row.outcome, errorCode: row.errorCode, environment: row.environment },
    }, tx);
    if (row.outcome !== 'enviado') {
      this.deps.logger?.warn?.({ event: 'fiscal.delivery.not_sent', documentId: row.documentId, deliveryId: row.id, kind: row.recipientKind, outcome: row.outcome, code: row.errorCode },
        'envio da nota fiscal não saiu');
    }
    return { delivery: toDeliveryView(row), replay: false };
  }

  /* ------------------------------------------------ rotina `envio-fiscal` ------------------------------------------------ */

  async autoSend(scope: FiscalScope, options: { audit: FiscalDeliverySystemAudit; limit?: number }): Promise<FiscalDeliveryReport> {
    const report: FiscalDeliveryReport = { processed: 0, failed: 0, skipped: 0 };
    const ctx: FiscalDeliveryContext = {
      ...scopeOf(scope), actorId: AUTO_SENDER, actorKind: 'sistema', ownOnly: false, audit: (event, tx) => options.audit(scopeOf(scope), event, tx),
    };
    const candidates = await this.deps.backend.transaction(scope, (tx) => this.repository.autoCandidates(tx, scope, this.deps.clock.now(), options.limit ?? 25));
    for (const candidate of candidates) {
      try {
        const result = await this.deliver(ctx, candidate.document.id, candidate.kind, { idempotencyKey: `auto:${candidate.kind}`, trigger: 'automatico' });
        if (result.replay) report.skipped += 1;
        else report.processed += 1;
      } catch (error) {
        if (error instanceof FiscalDeliveryError) {
          // A nota mudou de situação ou a configuração mudou entre a leitura e o envio: a próxima rodada decide.
          report.skipped += 1;
          continue;
        }
        report.failed += 1;
        this.deps.logger?.error({ event: 'fiscal.delivery.auto_failed', documentId: candidate.document.id, kind: candidate.kind, code: (error as { code?: string }).code ?? null },
          'envio automático da nota fiscal falhou nesta rodada');
      }
    }
    return report;
  }

  /* ------------------------------------------------ link público ------------------------------------------------ */

  async openLink(token: string): Promise<{ url: string; expiresInSeconds: number }> {
    const now = this.deps.clock.now();
    const claims = verifyDeliveryLink(this.deps.linkSecret, token, Math.floor(now.getTime() / 1000));
    if (!claims) throw new FiscalDeliveryError('FISCAL_DELIVERY_LINK_INVALID');
    const scope = { tenantId: claims.tenantId, companyId: claims.companyId };
    return this.deps.backend.transaction(scope, async (tx) => {
      const target = await this.repository.linkTarget(tx, scope, claims.deliveryId);
      const file = target ? (claims.file === 'xml' ? target.files.xml : target.files.pdf) : null;
      if (!target || !file || (target.delivery.outcome !== 'enviado' && target.delivery.outcome !== 'incerto') || target.documentStatus !== AUTHORIZED
        || target.delivery.linkExpiresAt === null || Date.parse(target.delivery.linkExpiresAt) < now.getTime()) {
        throw new FiscalDeliveryError('FISCAL_DELIVERY_LINK_INVALID');
      }
      const extension = claims.file === 'pdf' ? 'pdf' : 'xml';
      try {
        const url = await this.deps.storage.createSignedDownloadUrl({
          key: file.objectKey, ttlSeconds: DELIVERY_OPEN_TTL_SECONDS, contentType: claims.file === 'pdf' ? 'application/pdf' : 'application/xml',
          contentDisposition: buildContentDisposition(`nota-fiscal.${extension}`, 'attachment'),
        });
        return { url, expiresInSeconds: DELIVERY_OPEN_TTL_SECONDS };
      } catch {
        throw new FiscalDeliveryError('FISCAL_DELIVERY_STORAGE_UNAVAILABLE');
      }
    });
  }
}

function modelLabel(type: string): string {
  return (FISCAL_MODEL_INFO as Readonly<Record<string, { label: string }>>)[type]?.label ?? 'Nota fiscal';
}
