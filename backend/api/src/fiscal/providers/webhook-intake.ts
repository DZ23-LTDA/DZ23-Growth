/**
 * F4-D5 (REQ-F4-033): aviso (webhook) do provedor fiscal → SÓ agenda reconsulta.
 *
 *   POST /api/fiscal/webhooks/:provider/:token   (`plugins/fiscal-webhooks.ts`, rota pública)
 *
 * Duas provas, as duas obrigatórias:
 *   1. o TOKEN SECRETO NO CAMINHO, por empresa e por provedor: `<id da conexão>.<HMAC-SHA256(chave do servidor,
 *      provedor|inquilino|empresa|conexão)>` em base64url. A empresa vem do token (nunca do corpo); conexão apagada ou
 *      não validada invalida o token; conferido em tempo constante;
 *   2. a AUTENTICAÇÃO DO PROVEDOR no cabeçalho, conferida pelo próprio adaptador (`verifyWebhook`): HMAC com janela de
 *      300 s e rotação no `open_notas_br` v2; cabeçalho de autorização na Focus. Segredo por AMBIENTE (decisão da D5,
 *      PEND-62): o token do caminho já separa as empresas e o aviso não muda estado.
 *
 * O corpo NUNCA muda o estado da nota: do aviso sai só "reconsulte a referência X"; a nota pendente da empresa com essa
 * referência no provedor ganha `next_check_at = agora` e o worker `reconsulta-fiscal` (D4) pergunta ao provedor. Corpo
 * de até 256 KB. Aviso inválido → 400 sem detalhe e nada gravado. Aviso repetido (mesmo id de entrega, ou nota já
 * agendada) → 200 sem efeito. Aviso da conta sem documento (`AVISO_SEM_DOCUMENTO`: certificado, serviço) → 200
 * `ignorado` (assinatura válida; nada a reconsultar; 4xx faria o provedor reenviar à toa). Aviso mais velho que o último
 * aplicado da mesma referência (`sequencia_aviso` do v2) → 200 `ignorado`.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import { isOpenNotasV2Error } from './open-notas/v2/errors-v2.js';
import { verifyOpenNotasV2Webhook } from './open-notas/v2/webhook-v2.js';

import type { FiscalProviderId } from './fiscal-provider.port.js';
import type { FiscalProviderSource, FiscalRoutingScope } from './router.js';

export const FISCAL_WEBHOOK_MAX_BYTES = 256 * 1024;
export const FISCAL_WEBHOOK_PROVIDERS = ['open_notas_br', 'focus_nfe'] as const satisfies readonly FiscalProviderId[];
const TOKEN_INFO = 'dz23:f4:fiscal-webhook-token:v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const MAC = /^[A-Za-z0-9_-]{43}$/u;
/** Avisos já vistos lembrados por instância (o banco é a segunda barreira: nota já agendada não muda). */
const SEEN_LIMIT = 10_000;
const SEEN_TTL_MS = 24 * 60 * 60 * 1000;

export class FiscalWebhookError extends Error {
  readonly expose = true;
  readonly statusCode = 400;
  readonly code = 'FISCAL_WEBHOOK_INVALID';

  constructor() {
    // Sem detalhe: quem manda aviso falso não aprende qual das provas falhou.
    super('Aviso do provedor fiscal recusado.');
    this.name = 'FiscalWebhookError';
  }
}

/** Conexão da empresa com o provedor, achada pelo id (antes de haver inquilino) — só se estiver validada. */
export interface FiscalWebhookConnectionLookup {
  findConnection(connectionId: string, providerId: FiscalProviderId): Promise<FiscalRoutingScope | null>;
}

export type FiscalRecheckRequestResult = 'agendada' | 'ja_agendada' | 'sem_pendencia' | 'desconhecida';

/** "Reconsulte a nota X": a nota pendente da empresa ganha `next_check_at = agora`. Nunca muda estado nem prova. */
export interface FiscalRecheckRequests {
  request(scope: FiscalRoutingScope, input: { providerId: FiscalProviderId; reference: string }): Promise<FiscalRecheckRequestResult>;
}

export type FiscalWebhookResult =
  | { status: FiscalRecheckRequestResult }
  | { status: 'repetido' }
  | { status: 'ignorado'; reason: 'aviso_sem_documento' | 'aviso_antigo' };

export function isFiscalWebhookProvider(value: unknown): value is (typeof FISCAL_WEBHOOK_PROVIDERS)[number] {
  return typeof value === 'string' && (FISCAL_WEBHOOK_PROVIDERS as readonly string[]).includes(value);
}

function mac(key: Buffer, providerId: FiscalProviderId, scope: FiscalRoutingScope, connectionId: string): string {
  return createHmac('sha256', key).update(`${TOKEN_INFO}|${providerId}|${scope.tenantId}|${scope.companyId}|${connectionId}`, 'utf8').digest('base64url');
}

/**
 * Token do caminho. A chave do servidor (≥ 32 bytes) é derivada do segredo da app na junção; trocar a chave invalida
 * todos os tokens (a empresa recadastra a URL do aviso no provedor).
 */
export class FiscalWebhookTokens {
  private readonly key: Buffer;

  constructor(key: Buffer | string, private readonly connections: FiscalWebhookConnectionLookup) {
    const bytes = Buffer.isBuffer(key) ? key : Buffer.from(key, 'utf8');
    if (bytes.byteLength < 32) throw new Error('FISCAL_WEBHOOK_TOKEN_KEY_TOO_SHORT');
    this.key = Buffer.from(bytes);
  }

  /** Token da conexão (para a tela de Configurações fiscais mostrar a URL a cadastrar no provedor). */
  tokenFor(providerId: FiscalProviderId, scope: FiscalRoutingScope, connectionId: string): string {
    if (!UUID.test(connectionId)) throw new Error('FISCAL_WEBHOOK_CONNECTION_ID_INVALID');
    return `${connectionId}.${mac(this.key, providerId, scope, connectionId)}`;
  }

  pathFor(providerId: FiscalProviderId, scope: FiscalRoutingScope, connectionId: string): string {
    return `/api/fiscal/webhooks/${providerId}/${this.tokenFor(providerId, scope, connectionId)}`;
  }

  /** Empresa do token, ou `null` (formato, conexão ou assinatura do token errados). */
  async resolve(providerId: FiscalProviderId, token: string): Promise<FiscalRoutingScope | null> {
    if (typeof token !== 'string' || token.length > 200) return null;
    const [connectionId, received, extra] = token.split('.');
    if (extra !== undefined || !connectionId || !received || !UUID.test(connectionId) || !MAC.test(received)) return null;
    const scope = await this.connections.findConnection(connectionId, providerId);
    if (!scope) return null;
    const expected = Buffer.from(mac(this.key, providerId, scope, connectionId), 'utf8');
    const given = Buffer.from(received, 'utf8');
    return given.length === expected.length && timingSafeEqual(given, expected) ? { tenantId: scope.tenantId, companyId: scope.companyId } : null;
  }
}

export interface FiscalWebhookIntakeDeps {
  providers: FiscalProviderSource;
  tokens: Pick<FiscalWebhookTokens, 'resolve'>;
  rechecks: FiscalRecheckRequests;
  /**
   * F7-ON-AUTO: segredo do aviso SÓ desta empresa, quando a conta dela foi ligada pelo DZ23. Com ele, a assinatura do ambiente (ou de outra empresa)
   * não vale. `null` = segredo do ambiente.
   */
  companySecret?: (scope: FiscalRoutingScope) => Promise<string | null>;
  now?: () => number;
}

export class FiscalWebhookIntake {
  private readonly seen = new Map<string, number>();
  private readonly sequences = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly deps: FiscalWebhookIntakeDeps) {
    this.now = deps.now ?? Date.now;
  }

  async handle(provider: string, token: string, rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): Promise<FiscalWebhookResult> {
    if (!isFiscalWebhookProvider(provider)) throw new FiscalWebhookError();
    if (!Buffer.isBuffer(rawBody) || rawBody.byteLength > FISCAL_WEBHOOK_MAX_BYTES) throw new FiscalWebhookError();
    const client = this.deps.providers.get(provider);
    if (!client) throw new FiscalWebhookError();
    const scope = await this.deps.tokens.resolve(provider, token);
    if (!scope) throw new FiscalWebhookError();

    let notice: { reference: string; noticeId: string | null; sequence?: number | null };
    try {
      const own = provider === 'open_notas_br' ? await this.deps.companySecret?.(scope) ?? null : null;
      notice = own === null ? client.verifyWebhook(rawBody, headers) : verifyOpenNotasV2Webhook({ secrets: [own] }, rawBody, headers, new Date(this.now()));
    } catch (error) {
      // Assinatura válida, mas aviso da conta (certificado, serviço): nada a reconsultar.
      if (isOpenNotasV2Error(error) && error.providerCode === 'AVISO_SEM_DOCUMENTO') return { status: 'ignorado', reason: 'aviso_sem_documento' };
      throw new FiscalWebhookError();
    }

    const companyKey = `${provider}\u0000${scope.tenantId}\u0000${scope.companyId}`;
    this.forgetOld();
    if (notice.noticeId !== null) {
      const key = `${companyKey}\u0000aviso\u0000${notice.noticeId}`;
      if (this.seen.has(key)) return { status: 'repetido' };
      this.remember(key);
    }
    const sequence = typeof notice.sequence === 'number' ? notice.sequence : null;
    const referenceKey = `${companyKey}\u0000ref\u0000${notice.reference}`;
    if (sequence !== null) {
      const last = this.sequences.get(referenceKey);
      if (last !== undefined && sequence <= last) return { status: 'ignorado', reason: 'aviso_antigo' };
      this.sequences.set(referenceKey, sequence);
      if (this.sequences.size > SEEN_LIMIT) this.sequences.delete(this.sequences.keys().next().value as string);
    }
    return { status: await this.deps.rechecks.request(scope, { providerId: provider, reference: notice.reference }) };
  }

  private remember(key: string): void {
    this.seen.set(key, this.now());
    if (this.seen.size > SEEN_LIMIT) this.seen.delete(this.seen.keys().next().value as string);
  }

  private forgetOld(): void {
    const limit = this.now() - SEEN_TTL_MS;
    for (const [key, at] of this.seen) {
      if (at >= limit) break;
      this.seen.delete(key);
    }
  }
}

/** Em memória (testes e app de teste): referência → estado da nota e próxima reconsulta. */
export function inMemoryFiscalRecheckRequests(
  documents: Array<{ scope: FiscalRoutingScope; providerId: FiscalProviderId; reference: string; status: string; nextCheckAt: number | null }>,
  now: () => number = Date.now,
): FiscalRecheckRequests & { writes: number } {
  const pending = new Set(['processando', 'situacao_incerta', 'em_contingencia', 'cancelamento_pendente']);
  const store = {
    writes: 0,
    async request(scope: FiscalRoutingScope, input: { providerId: FiscalProviderId; reference: string }): Promise<FiscalRecheckRequestResult> {
      const doc = documents.find((item) => item.scope.tenantId === scope.tenantId && item.scope.companyId === scope.companyId
        && item.providerId === input.providerId && item.reference === input.reference);
      if (!doc) return 'desconhecida';
      if (!pending.has(doc.status)) return 'sem_pendencia';
      if (doc.nextCheckAt !== null && doc.nextCheckAt <= now()) return 'ja_agendada';
      doc.nextCheckAt = now();
      store.writes += 1;
      return 'agendada';
    },
  };
  return store;
}
