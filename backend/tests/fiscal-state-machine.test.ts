import { describe, expect, it } from 'vitest';

import {
  FISCAL_STATUS_TRANSITIONS,
  LIVE_FISCAL_STATUSES,
  PENDING_FISCAL_STATUSES,
  RETRYABLE_FISCAL_STATUSES,
  assertTransition,
  canTransition,
  fiscalTransitionPairs,
  isProviderNotSent,
  isLiveFiscalStatus,
  nextRecheckDelayMs,
  RECHECK_ALERT_AFTER_MS,
} from '../api/src/fiscal/issuance/state-machine.js';
import { FiscalIssuanceError } from '../api/src/fiscal/issuance/fiscal-document.types.js';
import { CANONICAL_FISCAL_STATUSES } from '../api/src/fiscal/providers/index.js';

/*
 * F4-D4: máquina de estados canônica do documento fiscal (REQ-F4-031, REQ-F4-032). A mesma tabela de pares vai para o
 * gatilho do banco (o teste estático da migração compara); aqui as regras de causa: incerteza só sai por CONSULTA;
 * autorizada nunca volta para rejeitada/processando; cancelada, rejeitada, denegada e erro de envio são finais.
 */
describe('F4-D4: máquina de estados do documento fiscal', () => {
  it('todo estado canônico tem linha na tabela, e só eles', () => {
    expect(Object.keys(FISCAL_STATUS_TRANSITIONS).sort()).toEqual([...CANONICAL_FISCAL_STATUSES].sort());
  });

  it.each([
    ['rascunho', 'enviando', 'reserva'],
    ['enviando', 'processando', 'resultado_envio'],
    ['enviando', 'autorizada', 'resultado_envio'],
    ['enviando', 'situacao_incerta', 'resultado_envio'],
    ['enviando', 'erro_envio', 'resultado_envio'],
    ['enviando', 'em_contingencia', 'resultado_envio'],
    ['processando', 'autorizada', 'consulta'],
    ['processando', 'rejeitada', 'consulta'],
    ['situacao_incerta', 'autorizada', 'consulta'],
    ['situacao_incerta', 'rejeitada', 'consulta'],
    ['situacao_incerta', 'processando', 'consulta'],
    ['em_contingencia', 'autorizada', 'consulta'],
    ['autorizada', 'cancelamento_pendente', 'pedido_cancelamento'],
    ['cancelamento_pendente', 'cancelada', 'resultado_cancelamento'],
    ['cancelamento_pendente', 'autorizada', 'resultado_cancelamento'],
    ['processando', 'processando', 'consulta'],
    // A-02: o emissor disse "documento não encontrado" (404 inequívoco): o envio nunca chegou lá.
    ['situacao_incerta', 'erro_envio', 'consulta_nao_localizada'],
    ['enviando', 'erro_envio', 'consulta_nao_localizada'],
    // F4-FIX-DS-D (item 8): o "não saiu" explícito do open_notas_br (o serviço confere a mesma conexão do envio).
    ['situacao_incerta', 'erro_envio', 'consulta_nao_enviada'],
    ['enviando', 'erro_envio', 'consulta_nao_enviada'],
  ] as const)('%s → %s por %s é permitida', (from, to, cause) => {
    expect(canTransition(from, to, cause)).toBe(true);
    expect(() => assertTransition(from, to, cause)).not.toThrow();
  });

  it.each([
    ['autorizada', 'rejeitada', 'consulta'],
    ['autorizada', 'processando', 'consulta'],
    ['autorizada', 'situacao_incerta', 'consulta'],
    ['autorizada', 'denegada', 'consulta'],
    ['cancelada', 'autorizada', 'consulta'],
    ['cancelada', 'cancelamento_pendente', 'pedido_cancelamento'],
    ['rejeitada', 'autorizada', 'consulta'],
    ['rejeitada', 'enviando', 'reserva'],
    ['denegada', 'autorizada', 'consulta'],
    ['erro_envio', 'enviando', 'reserva'],
    ['situacao_incerta', 'autorizada', 'resultado_envio'],
    ['situacao_incerta', 'rejeitada', 'resultado_envio'],
    ['processando', 'erro_envio', 'consulta'],
    ['rascunho', 'autorizada', 'resultado_envio'],
    // A-02: incerteza só vira "não saiu" com o "não encontrado" do emissor; consulta comum, timeout ou envio, nunca.
    ['situacao_incerta', 'erro_envio', 'consulta'],
    ['situacao_incerta', 'erro_envio', 'resultado_envio'],
    ['processando', 'erro_envio', 'consulta_nao_localizada'],
    ['em_contingencia', 'erro_envio', 'consulta_nao_localizada'],
    ['cancelamento_pendente', 'erro_envio', 'consulta_nao_localizada'],
    ['autorizada', 'erro_envio', 'consulta_nao_localizada'],
    // F4-FIX-DS-D (item 7): consulta comum nunca leva a reserva parada a erro_envio (só o "nunca saiu" do emissor).
    ['enviando', 'erro_envio', 'consulta'],
    ['processando', 'erro_envio', 'consulta_nao_enviada'],
  ] as const)('%s → %s por %s é proibida', (from, to, cause) => {
    expect(canTransition(from, to, cause)).toBe(false);
    let error: unknown;
    try {
      assertTransition(from, to, cause);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(FiscalIssuanceError);
    expect((error as FiscalIssuanceError).code).toBe('FISCAL_TRANSITION_FORBIDDEN');
  });

  it('F4-FIX-DS-D (item 8): "não saiu" só vale do open_notas_br com o estado erro_envio e HTTP 200', () => {
    const sent = { status: 'erro_envio' as const, providerStatus: 'erro_envio', httpStatus: 200 };
    expect(isProviderNotSent('open_notas_br', sent)).toBe(true);
    expect(isProviderNotSent('focus_nfe', sent)).toBe(false);
    expect(isProviderNotSent('open_notas_br', { ...sent, httpStatus: 400 })).toBe(false);
    expect(isProviderNotSent('open_notas_br', { ...sent, providerStatus: 'requisicao_invalida' })).toBe(false);
    expect(isProviderNotSent('open_notas_br', { ...sent, status: 'situacao_incerta' })).toBe(false);
  });

  it('estados finais não saem para lugar nenhum (F4-E5: erro_envio só volta a enviando pelo reenvio com a mesma referência, e a incerta quando o emissor tem a nota)', () => {
    for (const final of ['cancelada', 'rejeitada', 'denegada'] as const) {
      expect(FISCAL_STATUS_TRANSITIONS[final]).toEqual([]);
    }
    expect(FISCAL_STATUS_TRANSITIONS.erro_envio).toEqual(['enviando', 'situacao_incerta']);
    expect(canTransition('erro_envio', 'enviando', 'reenvio_mesma_referencia')).toBe(true);
    expect(canTransition('erro_envio', 'situacao_incerta', 'consulta_localizada')).toBe(true);
    for (const cause of ['reserva', 'resultado_envio', 'consulta', 'consulta_nao_localizada', 'consulta_nao_enviada'] as const) {
      expect(canTransition('erro_envio', 'enviando', cause)).toBe(false);
      expect(canTransition('erro_envio', 'situacao_incerta', cause)).toBe(false);
    }
    for (const final of ['cancelada', 'rejeitada', 'denegada', 'erro_envio'] as const) {
      expect(canTransition(final, final, 'consulta')).toBe(false);
    }
  });

  it('viva = conta para "uma nota por origem"; pendente = o worker reconsulta; nova tentativa só de rejeitada, denegada ou erro de envio', () => {
    expect([...LIVE_FISCAL_STATUSES].sort()).toEqual(
      ['autorizada', 'cancelamento_pendente', 'em_contingencia', 'enviando', 'processando', 'rascunho', 'situacao_incerta'].sort());
    expect([...PENDING_FISCAL_STATUSES].sort()).toEqual(['cancelamento_pendente', 'em_contingencia', 'enviando', 'processando', 'situacao_incerta'].sort());
    expect([...RETRYABLE_FISCAL_STATUSES].sort()).toEqual(['denegada', 'erro_envio', 'rejeitada']);
    expect(isLiveFiscalStatus('cancelada')).toBe(false);
    expect(isLiveFiscalStatus('situacao_incerta')).toBe(true);
  });

  it('pares para o gatilho do banco: sem repetição, todos de estados canônicos', () => {
    const pairs = fiscalTransitionPairs();
    expect(new Set(pairs.map((pair) => pair.join('>'))).size).toBe(pairs.length);
    for (const [from, to] of pairs) {
      expect(CANONICAL_FISCAL_STATUSES).toContain(from);
      expect(CANONICAL_FISCAL_STATUSES).toContain(to);
    }
    expect(pairs).toContainEqual(['situacao_incerta', 'autorizada']);
    expect(pairs).not.toContainEqual(['autorizada', 'rejeitada']);
  });

  it('reconsulta com espera 1, 2, 5, 15 e 60 min, depois de hora em hora, com alerta em 72 h', () => {
    const minutes = [0, 1, 2, 3, 4, 5, 10, 70].map((count) => nextRecheckDelayMs(count) / 60_000);
    expect(minutes).toEqual([1, 2, 5, 15, 60, 60, 60, 60]);
    expect(RECHECK_ALERT_AFTER_MS).toBe(72 * 3_600_000);
  });
});
