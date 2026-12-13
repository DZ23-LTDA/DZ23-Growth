/**
 * F4-E1: respostas SINTETICAS de cancelamento e de consulta de nota cancelada, coerentes com o catálogo da D1b (protocolo
 * do evento com os dígitos do modelo, tpEvento 110111, cStat 135, dhRegEvento) e SEMPRE do simulador/simulação. Nada de
 * rede nem dado real.
 */
import { FISCAL_MODEL_INFO } from '../../shared/src/fiscal-document-models.js';
import { authorizedOutcome } from './fiscal-issuance-fakes.js';

import type { CanonicalFiscalStatus, DocumentKind, ProviderEventOutcome, ProviderOutcome } from '../../api/src/fiscal/providers/index.js';

export const SINTETICO_CANCEL_AT = '2026-12-10T16:00:00.000Z';

/** Protocolo do EVENTO com os dígitos do modelo (começa por 8 para não se confundir com o de autorização, que começa por 9). */
export function eventProtocol(type: DocumentKind, seq = 1): string | null {
  const digits = FISCAL_MODEL_INFO[type].protocolDigits;
  return digits === null ? null : `8${String(seq).padStart(digits - 1, '0')}`;
}

/** Evento de cancelamento registrado com a prova do modelo; a nota já consta cancelada. */
export function cancelRegistered(type: DocumentKind, seq = 1, overrides: Partial<ProviderEventOutcome> = {}): ProviderEventOutcome & { documentStatus: CanonicalFiscalStatus } {
  const protocol = eventProtocol(type, seq);
  return {
    status: 'registrado', registeredAt: SINTETICO_CANCEL_AT, sequence: 1, ...(protocol ? { protocol } : {}),
    raw: { estado: 'registrado', prova: { tpEvento: '110111', nProt: protocol, cStat: '135', dhRegEvento: SINTETICO_CANCEL_AT }, marca: 'SINTETICO' },
    documentStatus: 'cancelada', ...overrides,
  };
}

/** Resposta 2xx do emissor SEM o protocolo do evento (o defeito do caminho antigo gravava `cancelledAt` aqui). */
export function cancelWithoutProtocol(): ProviderEventOutcome & { documentStatus: CanonicalFiscalStatus } {
  return { status: 'registrado', raw: { estado: 'cancelado', marca: 'SINTETICO' }, documentStatus: 'cancelada' };
}

export function cancelProcessing(): ProviderEventOutcome & { documentStatus: CanonicalFiscalStatus } {
  return { status: 'processando', raw: { estado: 'processando', marca: 'SINTETICO' }, documentStatus: 'cancelamento_pendente' };
}

export function cancelRejected(code = '501', message = 'Rejeição SINTETICO: Prazo de cancelamento superior ao previsto na Legislação'): ProviderEventOutcome & { documentStatus: CanonicalFiscalStatus } {
  return { status: 'rejeitado', rejection: { code, message }, raw: { estado: 'rejeitado', marca: 'SINTETICO' }, documentStatus: 'autorizada' };
}

/** Consulta da nota cancelada: autorização + `prova_evento` do cancelamento (contrato v2 do open_notas_br, ONB-031). */
export function cancelledConsult(type: DocumentKind, seq = 1, options: { withEventProof?: boolean; eventProtocolOverride?: string } = {}): ProviderOutcome {
  const authorized = authorizedOutcome(type, seq);
  const protocol = options.eventProtocolOverride ?? eventProtocol(type, seq);
  const raw: Record<string, unknown> = { ...authorized.raw, estado: 'cancelado' };
  if (options.withEventProof !== false) {
    raw.prova_evento = { tpEvento: '110111', nProt: protocol, cStat: '135', dhRegEvento: SINTETICO_CANCEL_AT };
  }
  return { ...authorized, status: options.withEventProof === false ? 'cancelamento_pendente' : 'cancelada', providerStatus: 'cancelado', raw };
}
