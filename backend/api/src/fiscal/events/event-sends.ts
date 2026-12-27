import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { currentRecordGuard } from '../../audit-trail/audit-origin.js';
import { IntegrationCredentialCrypto } from '../../integration-connections/index.js';
import { DrizzleOutsideSendsRepository } from '../../outside-sends/outside-sends.js';
import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { FiscalProviderId, ProviderEventOutcome } from '../providers/index.js';
import type { FiscalSendKind, OutsideOutcome, OutsideSend, OutsideSendState, OutsideSendsRepository, OutsideTurn } from '../../outside-sends/outside-sends.js';

/**
 * F7-FILA-EXTERNA, bloco b (PEND-268): cancelar, corrigir, inutilizar e manifestar passam pela fila `outside_sends`.
 *
 *   gravar     `put`, na MESMA transação que muda a nota. Na tela, já pega a vez; a ação de uma IA só grava, e quem manda é a rotina `eventos-de-nota`.
 *   de novo    quem não é o primeiro (`asksFirst`) pergunta ao emissor antes de repetir. Sem o protocolo nunca é dado por feito.
 *   relê       antes de mandar, a situação da nota: carta de nota que não está mais autorizada e inutilização de número que virou nota não saem.
 *   sem saber  tenta em 1, 5 e 15 minutos, e depois de hora em hora por 3 dias. Acabou o prazo: pendência de quem pediu (`incerto`).
 */
export type FiscalEventTurn = OutsideTurn & { /** Relógio do processo quando a vez foi pedida. */ askedAt: number };
export interface FiscalEventPut { kind: FiscalSendKind; recordId: string; /** Qual pedido é este: o mesmo de novo se junta ao que está aberto. */ sendKey: string; requestedBy: string;
  /** Se há outro pedido aberto para o registro e ninguém o está mandando, ele é encerrado e este entra. */ replaces?: true; request?: Readonly<Record<string, unknown>> }
/** `turn` nulo: outro está mandando, ou quem manda é a rotina. `busy`: há outro pedido aberto para o mesmo registro. */
export interface FiscalEventQueued { id: string; turn: FiscalEventTurn | null; busy: boolean }
/** O que a tela mostra do último envio. `nao_saiu` e `incerto` são pendência de `responsibleId`. */
export interface FiscalEventSending { action: 'cancelar' | 'corrigir' | 'inutilizar' | 'manifestar'; state: 'enviando' | 'enviado' | 'nao_saiu' | 'incerto'; code: string | null; since: string; responsibleId: string }

/** A vez dura 2 minutos no banco. Passado isto sem ter chamado o emissor, este processo ficou parado: desiste, e a rotina repete. */
const SEND_WITHIN_MS = 60_000;
const RETRY_SECONDS = [60, 300, 900] as const;
const RETRY_EVERY_SECONDS = 3600;
const GIVE_UP_MS = 72 * 3_600_000;
const ACTION: Readonly<Record<FiscalSendKind, FiscalEventSending['action']>> = { nota_cancelar: 'cancelar', nota_corrigir: 'corrigir', nota_inutilizar: 'inutilizar', nota_manifestar: 'manifestar' };
const STATE: Readonly<Record<OutsideSendState, FiscalEventSending['state']>> = { aguardando: 'enviando', enviando: 'enviando', enviado: 'enviado', nao_saiu: 'nao_saiu', incerto: 'incerto' };

/** Carta e inutilização: quem já tentou, ou pediu de novo o que tinha saído (`request` com `repeat`), pergunta antes de mandar. */
export const asksFirst = (turn: FiscalEventTurn | null): boolean => turn !== null && (turn.attempts > 1 || turn.request !== null);
/** Confira logo antes de chamar o emissor. Não nulo: não mande; é certo que este pedido não saiu. */
export const lateFor = (turn: FiscalEventTurn | null): { error: Error & { code: string }; notReached: true } | null => (turn !== null && Date.now() - turn.askedAt > SEND_WITHIN_MS
  ? { error: Object.assign(new Error('O DZ23 demorou para mandar o pedido, e ele não saiu.'), { code: 'OUTSIDE_SEND_LATE' }), notReached: true } : null);

/** A autoridade diz que este pedido já está lá: nota já cancelada (218, 420), evento repetido (573; 631 no CT-e e no MDF-e), faixa já inutilizada (206, 256, 563). */
const ALREADY_THERE: ReadonlySet<string> = new Set(['206', '218', '256', '420', '563', '573', '631']);
/**
 * R-F7-89: a recusa de um pedido REPETIDO. Só vale se o emissor respondeu pelo próprio pedido (o `open_notas_br` o reconhece) ou se acabou de dizer que não
 * o tinha (`absent`). Fora disso o primeiro pode ter valido: a recusa vira dúvida, e o DZ23 pergunta de novo.
 */
export function refusedAgain<Event extends ProviderEventOutcome>(event: Event, providerId: FiscalProviderId, absent: boolean): Event {
  if (event.status !== 'rejeitado') return event;
  const stands = (absent || providerId === 'open_notas_br') && !ALREADY_THERE.has(event.rejection?.code ?? '');
  return stands ? event : { ...event, status: 'situacao_incerta' };
}

/** Dos registros pedidos, as notas canceladas com a prova da autoridade: o pedido de cancelamento delas está resolvido, seja quem for que achou a prova. */
export type CancelledNotes<Tx> = (tx: Tx, scope: FiscalQueueScope, recordIds: readonly string[]) => Promise<ReadonlySet<string>>;
const cancelledNotes: CancelledNotes<DatabaseTransaction> = async (tx, scope, recordIds) => {
  const { rows } = await tx.execute(sql`SELECT d.id::text AS id FROM public.fiscal_documents AS d
     WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.id = ANY (${`{${recordIds.join(',')}}`}::uuid[]) AND d.canonical_status = 'cancelada'`);
  return new Set(rows.map((row) => String(row.id)));
};

/** Sem resposta: tenta de novo mais tarde; passado o prazo, vira pendência de quem pediu. */
export const askLater = (turn: FiscalEventTurn, code: string | undefined): OutsideOutcome => (Date.now() - Date.parse(turn.createdAt) > GIVE_UP_MS
  ? { state: 'incerto', code: code ?? 'FISCAL_EVENT_WITHOUT_PROOF' }
  : { state: 'de_novo', code: code ?? 'FISCAL_EVENT_WITHOUT_PROOF', retryInSeconds: RETRY_SECONDS[turn.attempts - 1] ?? RETRY_EVERY_SECONDS });

/** A reserva não recebe a chave do evento: uma IA não manda evento por ela. A pessoa manda, pela tela. */
export function assertEventRepeatable(providerId: string): void {
  if (providerId === 'focus_nfe' && currentRecordGuard()) throw new FiscalIssuanceError('FISCAL_SCREEN_ONLY', 'Pelo emissor desta empresa, este pedido só pode ser feito na tela do DZ23. Nada foi enviado.');
}

export class FiscalEventQueue<Tx = unknown> {
  private readonly seal: IntegrationCredentialCrypto;

  constructor(private readonly sends: OutsideSendsRepository<Tx>, secret: string, private readonly cancelled?: CancelledNotes<Tx>) {
    this.seal = new IntegrationCredentialCrypto({ secret, keyId: 'outside-sends-v1' });
  }

  private sealOf(scope: FiscalQueueScope, kind: string, id: string) {
    return { tenantId: scope.tenantId, companyId: scope.companyId, providerId: `envio:${kind}`, connectionId: id };
  }

  async put(tx: Tx, scope: FiscalQueueScope, put: FiscalEventPut): Promise<FiscalEventQueued> {
    const askedAt = Date.now();
    // Mais de uma volta só se o pedido anterior terminou, ou foi encerrado aqui, entre um comando e outro.
    for (let round = 0; round < 3; round += 1) {
      const id = randomUUID();
      const entry = await this.sends.enqueue(tx, scope, { id, kind: put.kind, recordId: put.recordId, sendKey: put.sendKey, requestedBy: put.requestedBy,
        ...(put.request ? { request: this.seal.encrypt(JSON.stringify(put.request), this.sealOf(scope, put.kind, id)) } : {}) });
      if (!entry.created && entry.id === id) continue;
      if (entry.kind !== put.kind || entry.sendKey !== put.sendKey) {
        const old = put.replaces ? await this.sends.claim(tx, scope, entry.id, [entry.kind]) : null;
        if (!old) return { id: entry.id, turn: null, busy: true };
        // O que já tinha sido tentado pode ter chegado: ninguém diz que não saiu.
        await this.sends.finish(tx, scope, old, { state: old.attempts > 1 ? 'incerto' : 'nao_saiu', code: 'FISCAL_EVENT_REPLACED' });
        continue;
      }
      if (currentRecordGuard()) return { id: entry.id, turn: null, busy: false };
      const turn = await this.sends.claim(tx, scope, entry.id, [put.kind]);
      return { id: entry.id, turn: turn && { ...turn, askedAt }, busy: false };
    }
    return { id: randomUUID(), turn: null, busy: true };
  }

  async next(tx: Tx, scope: FiscalQueueScope, kinds: readonly FiscalSendKind[]): Promise<FiscalEventTurn | null> {
    const askedAt = Date.now();
    const turn = await this.sends.claim(tx, scope, null, kinds);
    return turn && { ...turn, askedAt };
  }

  /** O pedido que foi cifrado. Falha se o segredo do servidor mudou com ele na fila. */
  read<T>(scope: FiscalQueueScope, turn: FiscalEventTurn): T {
    try {
      return JSON.parse(this.seal.decrypt(turn.request!, this.sealOf(scope, turn.kind, turn.id))) as T;
    } catch (cause) {
      throw Object.assign(new Error('O pedido guardado na fila não pôde ser lido.', { cause }), { code: 'OUTSIDE_SEND_UNREADABLE' });
    }
  }

  /** `false`: a vez venceu, ou é de outro. Quem chama não grava o resultado. */
  finish(tx: Tx, scope: FiscalQueueScope, turn: FiscalEventTurn, outcome: OutsideOutcome): Promise<boolean> {
    return this.sends.finish(tx, scope, turn, outcome);
  }

  latest(tx: Tx, scope: FiscalQueueScope, recordIds: readonly string[]): Promise<Map<string, OutsideSend>> {
    return this.sends.latest(tx, scope, recordIds);
  }

  async sending(tx: Tx, scope: FiscalQueueScope, recordIds: readonly string[]): Promise<Map<string, FiscalEventSending>> {
    const found = await this.sends.latest(tx, scope, recordIds);
    const cancels = [...found.values()].filter((send) => send.kind === 'nota_cancelar' && send.state !== 'enviado').map((send) => send.recordId);
    const done = cancels.length > 0 && this.cancelled ? await this.cancelled(tx, scope, cancels) : new Set<string>();
    return new Map([...found].flatMap(([recordId, send]) => (send.kind in ACTION
      ? [[recordId, { action: ACTION[send.kind as FiscalSendKind], ...(done.has(recordId) ? { state: 'enviado', code: null } as const : { state: STATE[send.state], code: send.code }),
        since: send.updatedAt, responsibleId: send.requestedBy }]] : [])));
  }
}

interface FiscalQueueScope { tenantId: string; companyId: string }

export const postgresFiscalEventQueue = (secret: string): FiscalEventQueue<DatabaseTransaction> => new FiscalEventQueue(new DrizzleOutsideSendsRepository(), secret, cancelledNotes);