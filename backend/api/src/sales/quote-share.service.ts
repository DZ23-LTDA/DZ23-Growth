import { createHash, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';

import { DEFAULT_BUSINESS_TIME_ZONE, businessDateOf, businessToday, zonedInstant } from '../../../shared/src/business-date.js';
import { idempotentSalesId, salesDocumentNotFound, salesTimeZoneOf, translateSalesError } from './sales.service.js';

import type { AuditEvent } from '../audit-trail/index.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { PartiesRepository } from '../parties/parties.types.js';
import type { SalesDocument, SalesDocumentStatus } from '../../../shared/src/sales.js';
import type { SalesContext, SalesStore } from './sales.service.js';
import type { SalesScope } from './sales.types.js';

/**
 * F2-C9: orçamento por link — o cliente abre o orçamento sem conta, aprova ou recusa; a empresa gera,
 * revoga e manda o link por e-mail.
 *
 * Segurança do link:
 *   - token = 32 bytes aleatórios (`randomBytes`, base64url, 43 caracteres). Ele só existe na resposta
 *     de criação; o banco guarda o SHA-256 (`token_hash`, único). Quem lê o banco não abre o link.
 *   - expira na validade do orçamento (fim do dia no fuso da empresa), no máximo 60 dias; gerar de novo revoga o
 *     anterior (um link ativo por orçamento); revogar é final.
 *   - token mal formado, inexistente, revogado, vencido, de orçamento convertido/expirado/em revisão ou de
 *     orçamento vencido: a MESMA resposta (`404 QUOTE_LINK_NOT_FOUND`), sem dizer o motivo.
 *   - a página pública mostra só o que o cliente precisa (empresa, cliente, itens, totais, validade,
 *     parcelas, observação para o cliente e rodapé); nunca custo, margem, observação interna ou fiscal,
 *     dono, vendedor nem ids internos.
 *   - rotas públicas com limite por IP (30/min, `PublicQuoteRateLimiter` + limite do Fastify);
 *     e-mail com limite de 20/hora por empresa, contado no banco com trava (`quote_share_email_sends`).
 *
 * Decisão: numa transação só (link travado, orçamento travado, transição do C4 pelo `SalesStore`,
 * decisão gravada, auditoria `system` com o nome informado); a auditoria falhar desfaz tudo. Decidido é
 * final: a mesma decisão repetida (mesmo nome) devolve o mesmo resultado (clique duplo, resposta perdida);
 * outra decisão → `409 QUOTE_ALREADY_DECIDED`. O IP fica só como HMAC-SHA-256.
 *
 * E-mail: só pela porta `QuoteEmailSender` (F2: `SimulatedQuoteEmailSender` em teste e desenvolvimento;
 * sem porta: `503 QUOTE_EMAIL_NOT_CONFIGURED`). Nada de envio real daqui.
 */

/* ------------------------------------------------------------------------------------------------
 * Constantes e erros
 * ---------------------------------------------------------------------------------------------- */

export const QUOTE_SHARE_MAX_DAYS = 60;
export const QUOTE_EMAIL_HOURLY_LIMIT = 20;
export const PUBLIC_QUOTE_PER_MINUTE = 30;
export const QUOTE_PUBLIC_PATH = '/orcamento/';
export const QUOTE_DECISIONS = ['aprovado', 'recusado'] as const;
export type QuoteDecision = (typeof QUOTE_DECISIONS)[number];

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const EMAIL_PATTERN = /^[^\s@<>,;:"()[\]\\]+@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?\.[A-Za-z]{2,63}$/u;
// eslint-disable-next-line no-control-regex -- recusar caractere de controle é o objetivo
const CONTROL = /[\u0000-\u001f\u007f]/u;
// eslint-disable-next-line no-control-regex -- no comentário, só quebra de linha e tabulação passam
const COMMENT_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

/** Orçamento que pode ganhar link (e voltar a ter link novo). */
const SHAREABLE = new Set<SalesDocumentStatus>(['rascunho', 'enviado', 'aprovado']);
/** Orçamento que o cliente vê pelo link (rascunho = de volta em revisão; expirado e convertido: fim). */
const PUBLIC_VISIBLE = new Set<SalesDocumentStatus>(['enviado', 'aprovado', 'recusado']);
/** Orçamento que pode ir por e-mail. */
const EMAILABLE = new Set<SalesDocumentStatus>(['enviado', 'aprovado']);

export type QuoteShareErrorCode =
  | 'QUOTE_LINK_NOT_FOUND'
  | 'QUOTE_ALREADY_DECIDED'
  | 'QUOTE_DECISION_CLOSED'
  | 'QUOTE_CHANGED'
  | 'QUOTE_DECISION_INVALID'
  | 'QUOTE_SHARE_NOT_ALLOWED'
  | 'QUOTE_SHARE_EXPIRED'
  | 'QUOTE_LINK_REQUIRED'
  | 'QUOTE_EMAIL_INVALID'
  | 'QUOTE_EMAIL_RATE_LIMITED'
  | 'QUOTE_EMAIL_NOT_CONFIGURED'
  | 'QUOTE_EMAIL_FAILED'
  | 'QUOTE_LINK_RATE_LIMITED';

const ERRORS: Record<QuoteShareErrorCode, { status: number; message: string }> = {
  QUOTE_LINK_NOT_FOUND: { status: 404, message: 'Este link de orçamento não está disponível. Peça um link novo para quem enviou o orçamento.' },
  QUOTE_ALREADY_DECIDED: { status: 409, message: 'Este orçamento já recebeu uma resposta. Para mudar, fale com quem enviou o orçamento.' },
  QUOTE_DECISION_CLOSED: { status: 409, message: 'Este orçamento não está mais aguardando a sua resposta (a empresa já o atualizou). Para mudar alguma coisa, fale com quem enviou o orçamento.' },
  QUOTE_CHANGED: { status: 409, message: 'A empresa mudou este orçamento enquanto você lia. A sua resposta não foi registrada: confira os valores atuais e responda de novo.' },
  QUOTE_DECISION_INVALID: { status: 400, message: 'Escolha aprovar ou recusar e informe seu nome (de 2 a 200 caracteres); o comentário aceita até 1.000 caracteres.' },
  QUOTE_SHARE_NOT_ALLOWED: { status: 409, message: 'Só orçamento em rascunho, enviado ou aprovado pode ter link e ser enviado. Atualize a tela e veja a situação do orçamento.' },
  QUOTE_SHARE_EXPIRED: { status: 422, message: 'A validade do orçamento já passou. Altere a validade e gere o link de novo.' },
  QUOTE_LINK_REQUIRED: { status: 409, message: 'Gere o link do orçamento (ou um link novo, se o anterior foi revogado ou venceu) antes de enviar por e-mail.' },
  QUOTE_EMAIL_INVALID: { status: 400, message: 'E-mail do destinatário inválido. Confira o endereço (um só) e a mensagem (até 2.000 caracteres).' },
  QUOTE_EMAIL_RATE_LIMITED: { status: 429, message: 'Esta empresa já enviou 20 orçamentos por e-mail na última hora. Espere um pouco ou mande o link pelo WhatsApp.' },
  QUOTE_EMAIL_NOT_CONFIGURED: { status: 503, message: 'O envio de e-mail ainda não está configurado. Copie o link e mande pelo WhatsApp, ou configure o e-mail em Integrações.' },
  QUOTE_EMAIL_FAILED: { status: 502, message: 'O provedor de e-mail não aceitou o envio. Nada foi registrado; tente de novo em instantes.' },
  QUOTE_LINK_RATE_LIMITED: { status: 429, message: 'Muitas tentativas seguidas. Espere um minuto e tente de novo.' },
};

/** `{ code, message }` com status HTTP; 429 leva `Retry-After`. O tratador de erros da API devolve como veio. */
export class QuoteShareError extends Error {
  readonly expose = true;
  readonly statusCode: number;
  readonly details: Record<string, unknown> = {};
  readonly responseHeaders?: Record<string, string>;

  constructor(readonly code: QuoteShareErrorCode, options: { retryAfterSeconds?: number } = {}) {
    super(ERRORS[code].message);
    this.name = 'QuoteShareError';
    this.statusCode = ERRORS[code].status;
    if (options.retryAfterSeconds !== undefined) {
      this.responseHeaders = { 'Retry-After': String(Math.max(1, Math.ceil(options.retryAfterSeconds))) };
    }
  }
}

const notFound = () => new QuoteShareError('QUOTE_LINK_NOT_FOUND');

/* ------------------------------------------------------------------------------------------------
 * Tipos e portas
 * ---------------------------------------------------------------------------------------------- */

export interface QuoteShareLink {
  id: string;
  documentId: string;
  tokenHash: string;
  expiresAt: string;
  revokedAt?: string;
  viewedAt?: string;
  decidedAt?: string;
  decision?: QuoteDecision;
  decisionName?: string;
  decisionComment?: string;
  decisionIpHash?: string;
  createdBy: string;
  createdAt: string;
}

export interface QuoteEmailSendRecord {
  id: string;
  documentId: string;
  linkId: string;
  recipientHash: string;
  recipientMasked: string;
  provider: string;
  providerMessageId: string;
  idempotencyKey?: string;
  createdBy: string;
  createdAt: string;
}

export type NewQuoteShareLink = { id: string; documentId: string; tokenHash: string; expiresAt: Date; actorId: string; at: Date };
export type QuoteLinkDecisionInput = { decision: QuoteDecision; name: string; comment?: string; ipHash?: string; at: Date };
export type NewQuoteEmailSend = Omit<QuoteEmailSendRecord, 'createdAt'> & { at: Date };

/**
 * Armazenamento dos links e dos envios. Escritas na transação de quem chama (a mesma do orçamento, aberta
 * pelo `SalesStore` da C4, no escopo da empresa); leituras sem `tx` abrem a própria transação de escopo.
 * `resolveScope` é a única leitura sem empresa: devolve só a empresa do link ATIVO com aquele hash.
 */
export interface QuoteShareLinksRepository<Tx = unknown> {
  resolveScope(tokenHash: string, now: Date): Promise<SalesScope | null>;
  findByTokenHash(scope: SalesScope, tokenHash: string, tx?: Tx, lock?: boolean): Promise<QuoteShareLink | null>;
  /** Revoga os links não revogados do documento; devolve quantos. */
  revokeActive(tx: Tx, scope: SalesScope, documentId: string, actorId: string, at: Date): Promise<number>;
  insert(tx: Tx, scope: SalesScope, input: NewQuoteShareLink): Promise<QuoteShareLink>;
  /** Grava a primeira visualização (depois, não muda). */
  markViewed(tx: Tx, scope: SalesScope, id: string, at: Date): Promise<void>;
  /** Grava a decisão se ainda não houver; `null` se outra decisão chegou antes (ou o link foi revogado). */
  decide(tx: Tx, scope: SalesScope, id: string, input: QuoteLinkDecisionInput): Promise<QuoteShareLink | null>;
  /** Fila dos envios da empresa até o fim da transação (o limite por hora vale sob concorrência). */
  lockEmailQuota(tx: Tx, scope: SalesScope): Promise<void>;
  countEmailsSince(tx: Tx, scope: SalesScope, since: Date): Promise<{ count: number; oldest?: Date }>;
  findEmailSend(scope: SalesScope, id: string, tx?: Tx): Promise<QuoteEmailSendRecord | null>;
  recordEmailSend(tx: Tx, scope: SalesScope, input: NewQuoteEmailSend): Promise<QuoteEmailSendRecord>;
  /** Só na memória: foto do estado para desfazer junto com a transação das vendas. */
  checkpoint?(): () => void;
}

/** Dados públicos da empresa que emite o orçamento (cabeçalho da página e assinatura do e-mail). */
export interface PublicQuoteSeller {
  name: string;
  document?: string;
  email?: string;
  phone?: string;
  city?: string;
  state?: string;
}

export interface QuoteSellerLookup {
  seller(scope: SalesScope): Promise<PublicQuoteSeller>;
}

export interface QuoteEmailMessage {
  to: string;
  subject: string;
  text: string;
  /** Mesma chave = mesmo e-mail (o provedor real deduplica por ela). */
  idempotencyKey: string;
}

/** Porta do e-mail. A F2 só tem o simulador; o adaptador real (Resend/SMTP da empresa) liga em `app.ts`. */
export interface QuoteEmailSender {
  readonly provider: string;
  send(scope: SalesScope, message: QuoteEmailMessage): Promise<{ messageId: string }>;
}

/**
 * Simulador local da porta de e-mail: guarda a mensagem numa caixa de saída em memória e devolve um id.
 * Não abre conexão nenhuma. Produção não deve ligar este simulador (o `app.ts` decide).
 */
export class SimulatedQuoteEmailSender implements QuoteEmailSender {
  readonly provider = 'simulador';
  readonly outbox: Array<QuoteEmailMessage & { scope: SalesScope; messageId: string }> = [];
  /** Quando definido, o próximo envio falha com este erro (prova que nada é registrado). */
  failNext: Error | null = null;

  async send(scope: SalesScope, message: QuoteEmailMessage): Promise<{ messageId: string }> {
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = null;
      throw error;
    }
    const replay = this.outbox.find((entry) => entry.idempotencyKey === message.idempotencyKey);
    if (replay) return { messageId: replay.messageId };
    const messageId = `simulado-${this.outbox.length + 1}`;
    this.outbox.push({ ...message, scope: { ...scope }, messageId });
    return { messageId };
  }
}

export type QuoteShareContext = Pick<SalesContext, 'scope' | 'actorId' | 'audit' | 'authorize'>;
export type QuoteAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

export interface PublicQuoteView {
  seller: PublicQuoteSeller;
  /** FUSO-3: fuso da empresa que vende, para o cliente ler o dia da resposta e do fim do link como a empresa lê. */
  timeZone: string;
  customer: { name: string };
  quote: {
    number: number;
    /** FIX-REV-E: a versão que o cliente está lendo; volta na resposta dele. */
    version: string;
    status: SalesDocumentStatus;
    issueDate: string;
    validUntil?: string;
    expiresAt: string;
    items: Array<{ description: string; quantity: string; unitPriceCents: number; discountCents: number; totalCents: number }>;
    totals: { itemsCents: number; discountCents: number; freightCents: number; otherCostsCents: number; taxesOnTopCents?: number; totalCents: number };
    installments: Array<{ number: number; dueDate: string; amountCents: number; method: string }>;
    notes?: string;
    terms?: string;
  };
  decision: { decision: QuoteDecision; name: string; decidedAt: string } | null;
}

export interface PublicDecisionResult {
  number: number;
  decision: QuoteDecision;
  decidedBy: string;
  decidedAt: string;
  status: SalesDocumentStatus;
}

export interface QuoteEmailResult {
  id: string;
  sentAt: string;
  recipient: string;
  provider: string;
}

export type QuoteShareServiceOptions<Tx> = {
  /** O mesmo armazenamento das vendas (C4): trava, transição e trilha na mesma transação. */
  store: SalesStore<Tx>;
  links: QuoteShareLinksRepository<Tx>;
  parties: Pick<PartiesRepository<unknown>, 'get'>;
  seller: QuoteSellerLookup;
  /** Sem ela, enviar por e-mail responde 503 QUOTE_EMAIL_NOT_CONFIGURED. */
  email?: QuoteEmailSender;
  /** Origem do app (ex.: APP_PUBLIC_URL); o link é `<origem>/orcamento/<token>`. */
  publicBaseUrl: string;
  /** Chave do HMAC do IP de quem decide. */
  ipHashKey: string | Buffer;
  now?: () => Date;
  /** Dia fixo (AAAA-MM-DD), para teste. Sem ele: o dia de `now` no fuso da EMPRESA. */
  today?: () => string;
};

/* ------------------------------------------------------------------------------------------------
 * Funções puras
 * ---------------------------------------------------------------------------------------------- */

export function hashQuoteToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Fim do link: fim do dia da validade do orçamento no fuso da empresa (sem ele, America/Sao_Paulo),
 * no máximo 60 dias depois de agora; sem validade, 60 dias. Validade já passada: `null`.
 */
export function quoteLinkExpiry(validUntil: string | undefined, now: Date, timeZone: string = DEFAULT_BUSINESS_TIME_ZONE): Date | null {
  const cap = new Date(now.getTime() + QUOTE_SHARE_MAX_DAYS * DAY_MS);
  if (!validUntil) return cap;
  const end = new Date(zonedInstant(validUntil, 24 * 60, timeZone).getTime() - 1);
  if (end.getTime() <= now.getTime()) return null;
  return end.getTime() < cap.getTime() ? end : cap;
}

/** "c***@dominio" (o domínio fica; do nome, só a primeira letra). */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 254 || CONTROL.test(trimmed) || !EMAIL_PATTERN.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

function parseDecision(input: { decision?: unknown; name?: unknown; comment?: unknown }): { decision: QuoteDecision; name: string; comment?: string } {
  const invalid = () => new QuoteShareError('QUOTE_DECISION_INVALID');
  if (input.decision !== 'aprovado' && input.decision !== 'recusado') throw invalid();
  if (typeof input.name !== 'string' || CONTROL.test(input.name)) throw invalid();
  const name = input.name.replace(/\s+/gu, ' ').trim();
  if (name.length < 2 || name.length > 200) throw invalid();
  let comment: string | undefined;
  if (input.comment !== undefined && input.comment !== null) {
    if (typeof input.comment !== 'string' || COMMENT_CONTROL.test(input.comment)) throw invalid();
    const trimmed = input.comment.trim();
    if (trimmed.length > 1000) throw invalid();
    comment = trimmed.length > 0 ? trimmed : undefined;
  }
  return { decision: input.decision, name, ...(comment ? { comment } : {}) };
}

function cleanMessage(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || COMMENT_CONTROL.test(value) || value.length > 2000) throw new QuoteShareError('QUOTE_EMAIL_INVALID');
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Texto de cabeçalho de e-mail: sem quebra de linha nem controle. */
function headerText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim(); // eslint-disable-line no-control-regex -- limpar controle
}

function brDate(iso: string): string {
  const [year, month, day] = iso.slice(0, 10).split('-');
  return `${day}/${month}/${year}`;
}

function money(cents: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(cents / 100);
}

/* ------------------------------------------------------------------------------------------------
 * Limite das rotas públicas
 * ---------------------------------------------------------------------------------------------- */

/**
 * Janela deslizante por chave (IP), em memória do processo. Junto com o limite do Fastify (`config.rateLimit`
 * da rota), segura tentativa em massa de token. Tamanho limitado: chaves velhas saem primeiro.
 */
export class PublicQuoteRateLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly maxKeys: number;
  private readonly hits = new Map<string, number[]>();

  constructor(options: { limit?: number; windowMs?: number; now?: () => number; maxKeys?: number } = {}) {
    this.limit = options.limit ?? PUBLIC_QUOTE_PER_MINUTE;
    this.windowMs = options.windowMs ?? 60_000;
    this.now = options.now ?? Date.now;
    this.maxKeys = options.maxKeys ?? 10_000;
  }

  consume(key: string): { allowed: boolean; retryAfterSeconds: number } {
    const now = this.now();
    const recent = (this.hits.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((recent[0]! + this.windowMs - now) / 1000)) };
    }
    recent.push(now);
    this.hits.delete(key);
    this.hits.set(key, recent);
    if (this.hits.size > this.maxKeys) this.prune(now);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  private prune(now: number): void {
    for (const [key, times] of this.hits) {
      if (times.every((at) => now - at >= this.windowMs)) this.hits.delete(key);
    }
    for (const key of this.hits.keys()) {
      if (this.hits.size <= this.maxKeys) break;
      this.hits.delete(key);
    }
  }
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export class QuoteShareService<Tx = unknown> {
  private readonly store: SalesStore<Tx>;
  private readonly links: QuoteShareLinksRepository<Tx>;
  private readonly parties: Pick<PartiesRepository<unknown>, 'get'>;
  private readonly seller: QuoteSellerLookup;
  private readonly email: QuoteEmailSender | undefined;
  private readonly baseUrl: string;
  private readonly ipHashKey: string | Buffer;
  private readonly now: () => Date;

  constructor(private readonly options: QuoteShareServiceOptions<Tx>) {
    this.store = options.store;
    this.links = options.links;
    this.parties = options.parties;
    this.seller = options.seller;
    this.email = options.email;
    this.baseUrl = options.publicBaseUrl.replace(/\/+$/u, '');
    this.ipHashKey = options.ipHashKey;
    this.now = options.now ?? (() => new Date());
  }

  private todayIn(timeZone: string): string {
    return this.options.today?.() ?? businessToday(this.now(), timeZone);
  }

  /** Gera o link (revoga o anterior); rascunho vira enviado. A resposta é o único lugar onde o token aparece. */
  async share(context: QuoteShareContext, id: string): Promise<{ url: string; expiresAt: string; linkId: string }> {
    const { scope, actorId } = context;
    try {
      return await this.run(scope, async (tx) => {
        const doc = await this.store.repository.lock(tx, scope, id);
        if (!doc) throw salesDocumentNotFound();
        context.authorize(doc.ownerId, 'edit');
        if (doc.kind !== 'orcamento' || !SHAREABLE.has(doc.status)) throw new QuoteShareError('QUOTE_SHARE_NOT_ALLOWED');
        const now = this.now();
        const timeZone = await salesTimeZoneOf(this.store, scope, tx);
        const expiry = quoteLinkExpiry(doc.validUntil, now, timeZone);
        if (!expiry || (doc.validUntil !== undefined && doc.validUntil < this.todayIn(timeZone))) throw new QuoteShareError('QUOTE_SHARE_EXPIRED');
        const revoked = await this.links.revokeActive(tx, scope, doc.id, actorId, now);
        const token = randomBytes(32).toString('base64url');
        const link = await this.links.insert(tx, scope, { id: randomUUID(), documentId: doc.id, tokenHash: hashQuoteToken(token), expiresAt: expiry, actorId, at: now });
        let status = doc.status;
        if (doc.status === 'rascunho') {
          status = (await this.store.repository.transition(tx, scope, doc.id, 'enviado', actorId, 'Link de aprovação gerado')).after.status;
        }
        await context.audit({
          action: 'sales.quote.share',
          resource: 'sales_documents',
          recordId: doc.id,
          summary: `Orçamento nº ${doc.number}: link de aprovação gerado (vale até ${brDate(businessDateOf(new Date(link.expiresAt), timeZone))})`,
          before: { status: doc.status },
          after: { status, linkId: link.id, linkExpiresAt: link.expiresAt, previousLinksRevoked: revoked },
          scope,
        }, this.store.auditTransaction(tx));
        return { url: `${this.baseUrl}${QUOTE_PUBLIC_PATH}${token}`, expiresAt: link.expiresAt, linkId: link.id };
      });
    } catch (error) {
      throw translateSalesError(error);
    }
  }

  /** Revoga o link ativo do orçamento (o cliente passa a ver 404). Sem link ativo: `{ revoked: 0 }`. */
  async revoke(context: QuoteShareContext, id: string): Promise<{ revoked: number }> {
    const { scope, actorId } = context;
    try {
      return await this.run(scope, async (tx) => {
        const doc = await this.store.repository.lock(tx, scope, id);
        if (!doc) throw salesDocumentNotFound();
        context.authorize(doc.ownerId, 'edit');
        const revoked = await this.links.revokeActive(tx, scope, doc.id, actorId, this.now());
        if (revoked > 0) {
          await context.audit({
            action: 'sales.quote.share_revoke',
            resource: 'sales_documents',
            recordId: doc.id,
            summary: `Orçamento nº ${doc.number}: link de aprovação revogado`,
            after: { linksRevoked: revoked },
            scope,
          }, this.store.auditTransaction(tx));
        }
        return { revoked };
      });
    } catch (error) {
      throw translateSalesError(error);
    }
  }

  /**
   * Manda o link ATIVO deste orçamento por e-mail (o `url` recebido na criação; o banco não tem o token).
   * Limite de 20 por hora por empresa; com `idempotencyKey`, repetir devolve o mesmo envio sem mandar de
   * novo. O envio roda dentro da transação: se o provedor recusar, nada é contado nem auditado.
   */
  async sendEmail(context: QuoteShareContext, id: string, input: { to: string; url: string; message?: string; idempotencyKey?: string }): Promise<QuoteEmailResult> {
    const email = this.email;
    if (!email) throw new QuoteShareError('QUOTE_EMAIL_NOT_CONFIGURED');
    const { scope, actorId } = context;
    const to = normalizeEmail(input.to);
    if (!to) throw new QuoteShareError('QUOTE_EMAIL_INVALID');
    const message = cleanMessage(input.message);
    const token = this.tokenFromUrl(input.url);
    const sendId = input.idempotencyKey ? idempotentSalesId(scope, actorId, `quote-email:${id}`, input.idempotencyKey) : randomUUID();
    try {
      // Leituras de outros domínios antes da transação (nunca segurar conexão esperando outra).
      const seen = await this.store.repository.get(scope, id);
      if (!seen) throw salesDocumentNotFound();
      context.authorize(seen.ownerId, 'edit');
      const [seller, party] = await Promise.all([this.seller.seller(scope), this.parties.get(scope, seen.partyId)]);
      return await this.run(scope, async (tx) => {
        const doc = await this.store.repository.lock(tx, scope, id);
        if (!doc) throw salesDocumentNotFound();
        context.authorize(doc.ownerId, 'edit');
        if (input.idempotencyKey) {
          const replay = await this.links.findEmailSend(scope, sendId, tx);
          if (replay) return emailResult(replay);
        }
        const now = this.now();
        const link = token ? await this.links.findByTokenHash(scope, hashQuoteToken(token), tx) : null;
        if (!link || link.documentId !== doc.id || link.revokedAt || new Date(link.expiresAt).getTime() <= now.getTime()) {
          throw new QuoteShareError('QUOTE_LINK_REQUIRED');
        }
        if (doc.kind !== 'orcamento' || !EMAILABLE.has(doc.status)) throw new QuoteShareError('QUOTE_SHARE_NOT_ALLOWED');
        await this.links.lockEmailQuota(tx, scope);
        const usage = await this.links.countEmailsSince(tx, scope, new Date(now.getTime() - HOUR_MS));
        if (usage.count >= QUOTE_EMAIL_HOURLY_LIMIT) {
          const oldest = usage.oldest?.getTime() ?? now.getTime();
          throw new QuoteShareError('QUOTE_EMAIL_RATE_LIMITED', { retryAfterSeconds: (oldest + HOUR_MS - now.getTime()) / 1000 });
        }
        const url = `${this.baseUrl}${QUOTE_PUBLIC_PATH}${token}`;
        const mail = composeEmail({ doc, seller, customerName: party?.name, url, message,
          linkEndsOn: businessDateOf(new Date(link.expiresAt), await salesTimeZoneOf(this.store, scope, tx)) });
        let sent: { messageId: string };
        try {
          sent = await email.send(scope, { to, subject: mail.subject, text: mail.text, idempotencyKey: providerIdempotencyKey(scope, link.id, sendId) });
        } catch {
          throw new QuoteShareError('QUOTE_EMAIL_FAILED');
        }
        const recipient = maskEmail(to);
        const record = await this.links.recordEmailSend(tx, scope, {
          id: sendId,
          documentId: doc.id,
          linkId: link.id,
          recipientHash: createHash('sha256').update(to, 'utf8').digest('hex'),
          recipientMasked: recipient,
          provider: email.provider,
          providerMessageId: String(sent.messageId).slice(0, 998) || 'sem-id',
          ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
          createdBy: actorId,
          at: now,
        });
        await context.audit({
          action: 'sales.quote.email',
          resource: 'sales_documents',
          recordId: doc.id,
          summary: `Orçamento nº ${doc.number} enviado por e-mail para ${recipient}`,
          after: { sendId: record.id, linkId: link.id, recipient, provider: email.provider },
          scope,
        }, this.store.auditTransaction(tx));
        return emailResult(record);
      });
    } catch (error) {
      throw translateSalesError(error);
    }
  }

  /** O que o cliente vê. Grava a primeira visualização. */
  async publicView(token: string): Promise<PublicQuoteView> {
    if (!TOKEN_PATTERN.test(token)) throw notFound();
    const hash = hashQuoteToken(token);
    const now = this.now();
    const scope = await this.links.resolveScope(hash, now);
    if (!scope) throw notFound();
    const link = await this.links.findByTokenHash(scope, hash);
    const doc = link ? await this.store.repository.get(scope, link.documentId) : null;
    const timeZone = await salesTimeZoneOf(this.store, scope);
    if (!link || !doc || !this.usable(link, doc, now, this.todayIn(timeZone))) throw notFound();
    if (!link.viewedAt) {
      await this.run(scope, (tx) => this.links.markViewed(tx, scope, link.id, now));
    }
    const [seller, party, settings] = await Promise.all([
      this.seller.seller(scope),
      this.parties.get(scope, doc.partyId),
      this.store.repository.getSettings(scope),
    ]);
    return publicView(doc, link, seller, party?.name, settings.quoteFooter, timeZone);
  }

  /** Decisão do cliente: muda a situação do orçamento e registra quem decidiu, numa transação só. */
  async decide(token: string, input: { decision: QuoteDecision; name: string; comment?: string; version?: string }, meta: { ip: string | undefined; audit: QuoteAuditWriter }): Promise<PublicDecisionResult> {
    const parsed = parseDecision(input);
    if (!TOKEN_PATTERN.test(token)) throw notFound();
    const hash = hashQuoteToken(token);
    const now = this.now();
    const scope = await this.links.resolveScope(hash, now);
    if (!scope) throw notFound();
    try {
      return await this.run(scope, async (tx) => {
        const link = await this.links.findByTokenHash(scope, hash, tx, true);
        if (!link) throw notFound();
        const doc = await this.store.repository.lock(tx, scope, link.documentId);
        if (!doc || !this.usable(link, doc, now, this.todayIn(await salesTimeZoneOf(this.store, scope, tx)))) throw notFound();
        if (link.decidedAt) {
          if (link.decision === parsed.decision && link.decisionName === parsed.name) return decisionResult(link, doc);
          throw new QuoteShareError('QUOTE_ALREADY_DECIDED');
        }
        // Recusado pela empresa (ou decidido por outro link já revogado): o cliente não reverte daqui.
        if (doc.status === 'recusado') throw new QuoteShareError('QUOTE_ALREADY_DECIDED');
        // F2-FIX14: a decisão do cliente pelo link só vale para orçamento ENVIADO. Aprovado internamente
        // (ou em outra situação) não aceita aprovar nem recusar daqui — as transições internas não mudam.
        if (doc.status !== 'enviado') throw new QuoteShareError('QUOTE_DECISION_CLOSED');
        // FIX-REV-E: o cliente responde ao valor que está na tela dele, não a outro que entrou no meio.
        if (input.version !== undefined && input.version !== doc.version) throw new QuoteShareError('QUOTE_CHANGED');
        const actor = `cliente-link:${link.id}`;
        const reason = `Decisão do cliente pelo link: ${parsed.name}${parsed.comment ? ` — ${parsed.comment}` : ''}`.slice(0, 1000);
        const after: SalesDocument = (await this.store.repository.transition(tx, scope, doc.id, parsed.decision, actor, reason)).after;
        const decided = await this.links.decide(tx, scope, link.id, {
          ...parsed,
          ...(meta.ip ? { ipHash: createHmac('sha256', this.ipHashKey).update(meta.ip, 'utf8').digest('hex') } : {}),
          at: now,
        });
        if (!decided) throw new QuoteShareError('QUOTE_ALREADY_DECIDED');
        const verb = parsed.decision === 'aprovado' ? 'aprovado' : 'recusado';
        await meta.audit({
          action: 'sales.quote.public_decision',
          resource: 'sales_documents',
          recordId: doc.id,
          summary: `Orçamento nº ${doc.number} ${verb} pelo cliente pelo link (${parsed.name})`,
          before: { status: doc.status },
          after: {
            status: after.status,
            decision: parsed.decision,
            decidedByName: parsed.name,
            ...(parsed.comment ? { comment: parsed.comment } : {}),
            linkId: link.id,
          },
          actorKind: 'system',
          actorId: 'system',
          scope,
        }, this.store.auditTransaction(tx));
        return decisionResult(decided, after);
      });
    } catch (error) {
      throw translateSalesError(error);
    }
  }

  /* ---------------------------------------------------------------------------------------------- */

  /** Link aceito na página pública: não revogado, não vencido, orçamento visível e dentro da validade. */
  private usable(link: QuoteShareLink, doc: SalesDocument, now: Date, today: string): boolean {
    if (link.revokedAt || new Date(link.expiresAt).getTime() <= now.getTime()) return false;
    if (doc.kind !== 'orcamento' || !PUBLIC_VISIBLE.has(doc.status)) return false;
    return doc.validUntil === undefined || doc.validUntil >= today;
  }

  private tokenFromUrl(url: unknown): string | null {
    if (typeof url !== 'string') return null;
    let candidate = url.trim();
    const prefix = `${this.baseUrl}${QUOTE_PUBLIC_PATH}`;
    if (candidate.startsWith(prefix)) candidate = candidate.slice(prefix.length);
    return TOKEN_PATTERN.test(candidate) ? candidate : null;
  }

  /** Transação das vendas (C4) com os links junto; na memória, o que falhar desfaz os links também. */
  private run<T>(scope: SalesScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.store.transaction(scope, async (tx) => {
      const restore = this.links.checkpoint?.();
      try {
        return await work(tx);
      } catch (error) {
        restore?.();
        throw error;
      }
    });
  }
}

/**
 * F2-FIX14: chave de idempotência mandada ao provedor de e-mail, derivada (HKDF-SHA-256) da empresa,
 * do link e do id do envio (que já vem da chave do pedido). Nova tentativa da mesma ação (resposta
 * perdida, provedor fora do ar) manda a MESMA chave e o provedor não envia duas vezes; a chave crua do
 * pedido nunca sai daqui.
 */
export function providerIdempotencyKey(scope: SalesScope, linkId: string, sendId: string): string {
  const material = `${scope.tenantId} ${scope.companyId} ${linkId} ${sendId}`;
  return Buffer.from(hkdfSync('sha256', material, 'dz23-quote-email', 'f2-fix14:quote-email-provider', 32)).toString('hex');
}

function emailResult(record: QuoteEmailSendRecord): QuoteEmailResult {
  return { id: record.id, sentAt: record.createdAt, recipient: record.recipientMasked, provider: record.provider };
}

function decisionResult(link: QuoteShareLink, doc: SalesDocument): PublicDecisionResult {
  return {
    number: doc.number,
    decision: link.decision!,
    decidedBy: link.decisionName!,
    decidedAt: link.decidedAt!,
    status: doc.status,
  };
}

function publicView(doc: SalesDocument, link: QuoteShareLink, seller: PublicQuoteSeller, customerName: string | undefined, footer: string | undefined, timeZone: string): PublicQuoteView {
  // Tira os campos vazios (a página não recebe chave sem valor).
  const pick = <T>(value: Record<string, unknown>): T => Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined && entry !== null && entry !== '')) as T;
  return {
    seller: pick<PublicQuoteSeller>({ name: seller.name, document: seller.document, email: seller.email, phone: seller.phone, city: seller.city, state: seller.state }),
    timeZone,
    customer: { name: customerName ?? 'Cliente' },
    quote: pick<PublicQuoteView['quote']>({
      number: doc.number,
      version: doc.version,
      status: doc.status,
      issueDate: doc.issueDate,
      validUntil: doc.validUntil,
      expiresAt: link.expiresAt,
      items: doc.items.map((item) => ({
        description: item.description,
        quantity: item.quantity,
        unitPriceCents: item.unitPriceCents,
        discountCents: item.discountCents ?? 0,
        totalCents: item.lineTotalCents,
      })),
      totals: {
        itemsCents: doc.totals.itemsCents,
        discountCents: doc.totals.discountCents,
        freightCents: doc.totals.freightCents,
        otherCostsCents: doc.totals.otherCostsCents,
        ...(doc.totals.taxesOnTopCents ? { taxesOnTopCents: doc.totals.taxesOnTopCents } : {}),
        totalCents: doc.totals.totalCents,
      },
      installments: doc.installments.map((installment) => ({
        number: installment.number,
        dueDate: installment.dueDate,
        amountCents: installment.amountCents,
        method: installment.method,
      })),
      notes: doc.notes,
      terms: footer,
    }),
    decision: link.decidedAt ? { decision: link.decision!, name: link.decisionName!, decidedAt: link.decidedAt } : null,
  };
}

function composeEmail(input: { doc: SalesDocument; seller: PublicQuoteSeller; customerName: string | undefined; url: string; message: string | undefined; linkEndsOn: string }): { subject: string; text: string } {
  const sellerName = headerText(input.seller.name) || 'Sua empresa';
  const until = input.doc.validUntil ?? input.linkEndsOn;
  const lines = [
    `Olá${input.customerName ? `, ${headerText(input.customerName)}` : ''}!`,
    '',
    `${sellerName} enviou o orçamento nº ${input.doc.number} para você.`,
    ...(input.message ? ['', input.message] : []),
    '',
    `Total: ${money(input.doc.totals.totalCents)}`,
    `Válido até ${brDate(until)}.`,
    '',
    'Para ver os detalhes e aprovar ou recusar, abra:',
    input.url,
    '',
    'Este link é só seu: não encaminhe.',
  ];
  return { subject: headerText(`Orçamento nº ${input.doc.number} — ${sellerName}`).slice(0, 200), text: lines.join('\n') };
}

/* ------------------------------------------------------------------------------------------------
 * Memória (app de teste e desenvolvimento sem banco)
 * ---------------------------------------------------------------------------------------------- */

type StoredLink = QuoteShareLink & { scopeKey: string; tenantId: string; companyId: string };
type StoredSend = QuoteEmailSendRecord & { scopeKey: string };

const scopeKey = (scope: SalesScope) => JSON.stringify([scope.tenantId, scope.companyId]);

/**
 * Links e envios em memória com o contrato do Postgres: hash único, um link ativo por documento, decisão
 * e revogação finais, isolamento por empresa. Roda dentro da transação em série do `inMemorySalesStore`.
 */
export class InMemoryQuoteShareLinks implements QuoteShareLinksRepository<unknown> {
  private links: StoredLink[] = [];
  private sends: StoredSend[] = [];

  checkpoint(): () => void {
    const links = structuredClone(this.links);
    const sends = structuredClone(this.sends);
    return () => {
      this.links = links;
      this.sends = sends;
    };
  }

  async resolveScope(tokenHash: string, now: Date): Promise<SalesScope | null> {
    const link = this.links.find((row) => row.tokenHash === tokenHash);
    if (!link || link.revokedAt || new Date(link.expiresAt).getTime() <= now.getTime()) return null;
    return { tenantId: link.tenantId, companyId: link.companyId };
  }

  async findByTokenHash(scope: SalesScope, tokenHash: string): Promise<QuoteShareLink | null> {
    const link = this.links.find((row) => row.scopeKey === scopeKey(scope) && row.tokenHash === tokenHash);
    return link ? toLink(link) : null;
  }

  async revokeActive(_tx: unknown, scope: SalesScope, documentId: string, _actorId: string, at: Date): Promise<number> {
    let count = 0;
    for (const link of this.links) {
      if (link.scopeKey === scopeKey(scope) && link.documentId === documentId && !link.revokedAt) {
        link.revokedAt = at.toISOString();
        count += 1;
      }
    }
    return count;
  }

  async insert(_tx: unknown, scope: SalesScope, input: NewQuoteShareLink): Promise<QuoteShareLink> {
    if (!/^[a-f0-9]{64}$/u.test(input.tokenHash) || this.links.some((row) => row.tokenHash === input.tokenHash)) throw new Error('QUOTE_LINK_HASH_INVALID');
    if (this.links.some((row) => row.scopeKey === scopeKey(scope) && row.documentId === input.documentId && !row.revokedAt)) throw new Error('QUOTE_LINK_ACTIVE_DUPLICATE');
    const maxExpiry = input.at.getTime() + QUOTE_SHARE_MAX_DAYS * DAY_MS;
    if (input.expiresAt.getTime() <= input.at.getTime() || input.expiresAt.getTime() > maxExpiry) throw new Error('QUOTE_LINK_EXPIRY_INVALID');
    const stored: StoredLink = {
      id: input.id,
      documentId: input.documentId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt.toISOString(),
      createdBy: input.actorId,
      createdAt: input.at.toISOString(),
      scopeKey: scopeKey(scope),
      tenantId: scope.tenantId,
      companyId: scope.companyId,
    };
    this.links.push(stored);
    return toLink(stored);
  }

  async markViewed(_tx: unknown, scope: SalesScope, id: string, at: Date): Promise<void> {
    const link = this.links.find((row) => row.scopeKey === scopeKey(scope) && row.id === id);
    if (link && !link.viewedAt) link.viewedAt = at.toISOString();
  }

  async decide(_tx: unknown, scope: SalesScope, id: string, input: QuoteLinkDecisionInput): Promise<QuoteShareLink | null> {
    const link = this.links.find((row) => row.scopeKey === scopeKey(scope) && row.id === id);
    if (!link || link.decidedAt || link.revokedAt) return null;
    link.decidedAt = input.at.toISOString();
    link.decision = input.decision;
    link.decisionName = input.name;
    if (input.comment) link.decisionComment = input.comment;
    if (input.ipHash) link.decisionIpHash = input.ipHash;
    return toLink(link);
  }

  async lockEmailQuota(): Promise<void> {
    // Transações em série na memória: nada a travar.
  }

  async countEmailsSince(_tx: unknown, scope: SalesScope, since: Date): Promise<{ count: number; oldest?: Date }> {
    const recent = this.sends
      .filter((row) => row.scopeKey === scopeKey(scope) && new Date(row.createdAt).getTime() > since.getTime())
      .map((row) => new Date(row.createdAt).getTime())
      .sort((a, b) => a - b);
    return recent.length > 0 ? { count: recent.length, oldest: new Date(recent[0]!) } : { count: 0 };
  }

  async findEmailSend(scope: SalesScope, id: string): Promise<QuoteEmailSendRecord | null> {
    const row = this.sends.find((send) => send.scopeKey === scopeKey(scope) && send.id === id);
    return row ? toSend(row) : null;
  }

  async recordEmailSend(_tx: unknown, scope: SalesScope, input: NewQuoteEmailSend): Promise<QuoteEmailSendRecord> {
    if (this.sends.some((row) => row.id === input.id)) throw new Error('QUOTE_EMAIL_SEND_DUPLICATE');
    const { at, ...rest } = input;
    const stored: StoredSend = { ...rest, createdAt: at.toISOString(), scopeKey: scopeKey(scope) };
    this.sends.push(stored);
    return toSend(stored);
  }

  /** Para testes: o que está guardado (sem escopo). */
  dump(): QuoteShareLink[] {
    return this.links.map(toLink);
  }

  dumpEmails(): QuoteEmailSendRecord[] {
    return this.sends.map(toSend);
  }
}

function toLink(row: StoredLink): QuoteShareLink {
  const { scopeKey: _key, tenantId: _tenant, companyId: _company, ...link } = row;
  return structuredClone(link);
}

function toSend(row: StoredSend): QuoteEmailSendRecord {
  const { scopeKey: _key, ...send } = row;
  return structuredClone(send);
}
