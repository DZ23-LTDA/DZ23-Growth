/**
 * F4-D4: máquina de estados canônica do documento fiscal (REQ-F4-031, REQ-F4-032). Função pura: sem relógio, banco ou
 * rede. Os pares permitidos (sem a causa) vão para o gatilho do banco `dz23_private.f4_fiscal_document_guard`
 * (migração 20261210000550; o teste estático compara os dois).
 *
 * Regras:
 *  - `situacao_incerta` só sai por CONSULTA ao provedor (nunca pelo resultado de um envio: reenviar é proibido antes de
 *    reconsultar);
 *  - `autorizada` nunca volta para `rejeitada`, `denegada`, `processando` ou `situacao_incerta`; só vai para
 *    `cancelamento_pendente`/`cancelada` (com o protocolo do evento, E1);
 *  - `cancelada`, `rejeitada`, `denegada` e `erro_envio` são finais para o documento (nova tentativa = documento novo,
 *    `attempt + 1`, só de rejeitada, denegada ou erro de envio);
 *  - ficar no mesmo estado (consulta que não mudou nada) é permitido nos estados não finais;
 *  - A-02: `situacao_incerta` (e a reserva parada em `enviando`) vira `erro_envio` SÓ quando a consulta recebe do
 *    emissor o "documento não encontrado" inequívoco (HTTP 404 com o código de não encontrado e sem "pode ter sido
 *    processada"): o envio nunca chegou lá e a origem pode reemitir (tentativa nova, referência nova). Timeout, erro
 *    genérico ou qualquer outra resposta mantêm a incerteza (nunca arriscar nota em dobro).
 *  - F4-FIX-DS-D (itens 7 e 8): o mesmo vale para o `erro_envio` explícito do open_notas_br v2 na consulta (estado
 *    `erro_envio`, HTTP 200: "não saiu do open_notas_br", requisitos §erro_envio) — causa `consulta_nao_enviada`. As duas
 *    causas só valem com a consulta feita pela MESMA conexão/credencial do envio (quem decide é o serviço, que compara a
 *    identidade gravada na nota); consulta comum nunca leva a `erro_envio` (nem da reserva parada em `enviando`).
 *  - F4-E5: `erro_envio` só volta a `enviando` pelo reenvio da MESMA nota (causa `reenvio_mesma_referencia`), quando o
 *    emissor disse que não a tem ou que a autoridade não a recebeu; nenhum outro estado final sai.
 *  - K4I: e vai para `situacao_incerta` (causa `consulta_localizada`) quando se descobre que o emissor a tem.
 */

import { FiscalIssuanceError } from './fiscal-document.types.js';

import type { CanonicalFiscalStatus, ProviderOutcome } from '../providers/fiscal-provider.port.js';

export type FiscalTransitionCause = 'reserva' | 'resultado_envio' | 'consulta' | 'consulta_nao_localizada' | 'consulta_nao_enviada' | 'pedido_cancelamento'
  | 'resultado_cancelamento' | 'reenvio_mesma_referencia' | 'consulta_localizada';

/** `providerStatus` que os adaptadores (open_notas_br v2 e Focus) gravam quando a consulta diz "documento não encontrado". */
export const PROVIDER_STATUS_NOT_FOUND = 'nao_localizada';
/** K4I: a nota dada como não enviada que o emissor tem. O gatilho do banco só a deixa voltar à incerteza com esta marca ou a de baixo. */
export const PROVIDER_STATUS_FOUND_LATER = 'localizada_depois';
/** K4I: o emissor tem esta referência com outro conteúdo: a nota volta ao conteúdo que ele recebeu. */
export const PROVIDER_STATUS_OTHER_CONTENT = 'conteudo_diferente';

/** A consulta trouxe o "não encontrado" inequívoco do emissor (A-02)? */
export function isProviderNotFound(outcome: Pick<ProviderOutcome, 'status' | 'providerStatus' | 'httpStatus'>): boolean {
  return outcome.status === 'erro_envio' && outcome.providerStatus === PROVIDER_STATUS_NOT_FOUND && outcome.httpStatus === 404;
}

/**
 * F4-FIX-DS-D (item 8): a consulta ao open_notas_br v2 devolveu o estado `erro_envio` (HTTP 200): "não saiu do open_notas_br"
 * (validação local, certificado, rede antes de enviar à autoridade) — final no emissor. Só do open_notas_br: na Focus,
 * `erro_envio` na consulta é recusa do PEDIDO de consulta (4xx), não prova de que a nota não saiu.
 */
export function isProviderNotSent(providerId: string, outcome: Pick<ProviderOutcome, 'status' | 'providerStatus' | 'httpStatus'>): boolean {
  return providerId === 'open_notas_br' && outcome.status === 'erro_envio' && outcome.providerStatus === 'erro_envio' && outcome.httpStatus === 200;
}

type Rule = { to: CanonicalFiscalStatus; causes: readonly FiscalTransitionCause[] };

const SENT: readonly FiscalTransitionCause[] = ['resultado_envio', 'consulta'];
const CONSULT: readonly FiscalTransitionCause[] = ['consulta'];
const CANCEL_RESULT: readonly FiscalTransitionCause[] = ['resultado_cancelamento', 'consulta'];
const SEND_RESULT: readonly FiscalTransitionCause[] = ['resultado_envio'];
const NEVER_ISSUED: readonly FiscalTransitionCause[] = ['consulta_nao_localizada', 'consulta_nao_enviada'];

const RULES: Readonly<Record<CanonicalFiscalStatus, readonly Rule[]>> = Object.freeze({
  rascunho: [{ to: 'enviando', causes: ['reserva'] }],
  enviando: (['processando', 'autorizada', 'rejeitada', 'denegada', 'erro_envio', 'situacao_incerta', 'em_contingencia'] as const)
    .map((to) => ({ to, causes: to === 'erro_envio' ? [...SEND_RESULT, ...NEVER_ISSUED] : SENT })),
  processando: (['autorizada', 'rejeitada', 'denegada', 'situacao_incerta', 'em_contingencia'] as const).map((to) => ({ to, causes: CONSULT })),
  situacao_incerta: [
    ...(['processando', 'autorizada', 'rejeitada', 'denegada', 'em_contingencia'] as const).map((to) => ({ to, causes: CONSULT })),
    { to: 'erro_envio', causes: NEVER_ISSUED },
  ],
  em_contingencia: (['processando', 'autorizada', 'rejeitada', 'denegada', 'situacao_incerta'] as const).map((to) => ({ to, causes: CONSULT })),
  autorizada: [
    { to: 'cancelamento_pendente', causes: ['pedido_cancelamento', 'consulta'] },
    { to: 'cancelada', causes: CANCEL_RESULT },
  ],
  cancelamento_pendente: [
    { to: 'cancelada', causes: CANCEL_RESULT },
    // FIX-O16 (I-3): só a resposta EXPLÍCITA do evento de cancelamento (recusado / não saiu) devolve a nota a autorizada; a
    // consulta do DOCUMENTO dizendo "autorizada" não basta (o evento pode ser registrado depois) — a nota fica pendente.
    { to: 'autorizada', causes: ['resultado_cancelamento'] },
  ],
  cancelada: [],
  rejeitada: [],
  denegada: [],
  // F4-E5: a única saída de `erro_envio` é o reenvio da MESMA nota (mesma referência, mesmo corpo) quando o emissor disse
  // que não a tem ou que a autoridade não a recebeu (`events/contingency.ts`); o gatilho do banco exige o mesmo.
  erro_envio: [{ to: 'enviando', causes: ['reenvio_mesma_referencia'] }, { to: 'situacao_incerta', causes: ['consulta_localizada'] }],
});

/** Estados finais: não ficam "no mesmo estado" por consulta (a reconsulta não os visita). */
const FINAL_FISCAL_STATUSES: readonly CanonicalFiscalStatus[] = Object.freeze(['cancelada', 'rejeitada', 'denegada', 'erro_envio']);

/** Destinos permitidos de cada estado (sem o próprio estado). */
export const FISCAL_STATUS_TRANSITIONS: Readonly<Record<CanonicalFiscalStatus, readonly CanonicalFiscalStatus[]>> = Object.freeze(
  Object.fromEntries(Object.entries(RULES).map(([from, rules]) => [from, Object.freeze(rules.map((rule) => rule.to))])) as Record<
    CanonicalFiscalStatus, readonly CanonicalFiscalStatus[]>,
);

/** Contam para "uma nota viva por origem + tipo + finalidade" (índice UNIQUE parcial no banco). */
export const LIVE_FISCAL_STATUSES: readonly CanonicalFiscalStatus[] = Object.freeze([
  'rascunho', 'enviando', 'processando', 'autorizada', 'cancelamento_pendente', 'situacao_incerta', 'em_contingencia',
]);

/** O worker `reconsulta-fiscal` consulta estes (enviando = reserva sem resultado gravado, depois de 5 min). */
export const PENDING_FISCAL_STATUSES: readonly CanonicalFiscalStatus[] = Object.freeze([
  'enviando', 'processando', 'situacao_incerta', 'em_contingencia', 'cancelamento_pendente',
]);

/** Só destes sai uma tentativa nova (documento novo, referência nova, `substitui_referencia`). */
export const RETRYABLE_FISCAL_STATUSES: readonly CanonicalFiscalStatus[] = Object.freeze(['rejeitada', 'denegada', 'erro_envio']);

export const isLiveFiscalStatus = (status: CanonicalFiscalStatus): boolean => LIVE_FISCAL_STATUSES.includes(status);
export const isPendingFiscalStatus = (status: CanonicalFiscalStatus): boolean => PENDING_FISCAL_STATUSES.includes(status);
export const isRetryableFiscalStatus = (status: CanonicalFiscalStatus): boolean => RETRYABLE_FISCAL_STATUSES.includes(status);

export function canTransition(from: CanonicalFiscalStatus, to: CanonicalFiscalStatus, cause: FiscalTransitionCause): boolean {
  const rules = RULES[from];
  if (!rules) return false;
  // Ficar no mesmo estado (consulta sem novidade) vale para os estados não finais.
  if (from === to) return !FINAL_FISCAL_STATUSES.includes(from);
  return rules.some((rule) => rule.to === to && rule.causes.includes(cause));
}

export function assertTransition(from: CanonicalFiscalStatus, to: CanonicalFiscalStatus, cause: FiscalTransitionCause): void {
  if (!canTransition(from, to, cause)) {
    throw new FiscalIssuanceError('FISCAL_TRANSITION_FORBIDDEN', undefined, { from, to, cause });
  }
}

/** Pares (de, para) permitidos, sem a causa e sem o mesmo estado: a tabela do gatilho do banco. */
export function fiscalTransitionPairs(): Array<[CanonicalFiscalStatus, CanonicalFiscalStatus]> {
  return Object.entries(RULES).flatMap(([from, rules]) => rules.map((rule) => [from as CanonicalFiscalStatus, rule.to] as [CanonicalFiscalStatus, CanonicalFiscalStatus]));
}

/* ------------------------------------------------------------------------------------------------
 * Espera da reconsulta (worker): 1, 2, 5, 15 e 60 min; depois de hora em hora; alerta em 72 h
 * ---------------------------------------------------------------------------------------------- */

const MINUTE = 60_000;
const RECHECK_STEPS_MS: readonly number[] = [1 * MINUTE, 2 * MINUTE, 5 * MINUTE, 15 * MINUTE, 60 * MINUTE];
export const RECHECK_HOURLY_MS = 60 * MINUTE;
export const RECHECK_ALERT_AFTER_MS = 72 * 60 * MINUTE;
/** Reserva sem resultado gravado (queda entre o envio e a gravação) é reconsultada depois disto. */
export const RECHECK_STUCK_RESERVATION_MS = 5 * MINUTE;

/**
 * FIX-CODEX-O6 (C1): a reserva `enviando` ainda dentro do prazo da reserva tem o envio (POST) possivelmente em voo — o cliente
 * HTTP de cada emissor desiste muito antes (15 s). Nesse prazo a reconsulta não pergunta nada ao emissor: um "não encontrado"
 * dito antes de o emissor registrar o POST encerraria a tentativa e liberaria outro envio. Sem o instante da reserva, conta a
 * última gravação da nota; data ilegível também vale como em voo (nunca arriscar nota em dobro).
 */
export function isSendInFlight(row: { status: CanonicalFiscalStatus; recheck: { pendingSince: string | null }; updatedAt: string }, now: Date): boolean {
  if (row.status !== 'enviando') return false;
  const since = Date.parse(row.recheck.pendingSince ?? row.updatedAt);
  return !Number.isFinite(since) || now.getTime() - since < RECHECK_STUCK_RESERVATION_MS;
}

/** Espera até a próxima reconsulta, dado quantas já foram feitas nesta pendência. */
export function nextRecheckDelayMs(checksDone: number): number {
  const index = Number.isSafeInteger(checksDone) && checksDone >= 0 ? checksDone : 0;
  return RECHECK_STEPS_MS[index] ?? RECHECK_HOURLY_MS;
}
