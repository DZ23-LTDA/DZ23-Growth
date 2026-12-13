/**
 * F4-E1: prova do EVENTO de cancelamento (110111) por modelo — o que separa `cancelada` de `cancelamento_pendente`
 * (REQ-F4-031; risco 3 do plano: o caminho antigo gravava `cancelledAt` com qualquer 2xx). Função pura, sem relógio.
 *
 * Mesma régua do mapeamento da D1b (`status-mapping.ts`, `hasEventProof`), conferida DE NOVO aqui pelo serviço:
 * - modelos com nProt (NF-e, NFC-e, CT-e, CT-e OS, CT-e Simplificado, MDF-e: 15 dígitos; DC-e, NFCom, NFGas: 16 dígitos
 *   pelo XSD oficial): protocolo do evento com os dígitos do modelo; no bloco `prova_evento` do `open_notas_br` v2 também
 *   tpEvento 110111, cStat de evento registrado (135/136/155) e dhRegEvento;
 * - NFS-e (municipal e Nacional): o evento não tem nProt de SEFAZ; vale o registro com a data de processamento do
 *   autorizador (dhProc/dhRegEvento) — na Focus municipal, o `numero_protocolo` do cancelamento;
 * - Focus (NF-e/NFC-e): `numero_protocolo` do cancelamento (o `protocolo` da consulta é o da AUTORIZAÇÃO e não prova).
 * Sem prova → `null` (a nota fica `cancelamento_pendente` e a reconsulta conclui).
 */

import { FISCAL_MODEL_INFO } from '../../../../shared/src/fiscal-document-models.js';

import type { CanonicalFiscalStatus, DocumentKind, ProviderEventOutcome, ProviderOutcome } from '../providers/fiscal-provider.port.js';

export const CANCEL_EVENT_TYPE = '110111';
const EVENT_REGISTERED: ReadonlySet<string> = new Set(['135', '136', '155']);
const FREE_PROTOCOL = /^[0-9A-Za-z./-]{1,60}$/u;

export interface CancellationEventProof {
  /** Protocolo do evento (nProt); `null` só na NFS-e, cuja prova é a data de processamento. */
  protocol: string | null;
  /** Instante do registro do evento (ISO); `null` = o emissor não informou (o DZ23 usa o instante em que recebeu a prova). */
  registeredAt: string | null;
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 64 ? trimmed : undefined;
}

function iso(value: unknown): string | null {
  const raw = text(value);
  if (raw === undefined) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Protocolo com os dígitos do modelo (NFS-e: texto livre curto). */
export function isModelEventProtocol(type: DocumentKind, protocol: string | undefined): protocol is string {
  if (protocol === undefined) return false;
  const digits = FISCAL_MODEL_INFO[type].protocolDigits;
  return digits === null ? FREE_PROTOCOL.test(protocol) : new RegExp(`^\\d{${digits}}$`, 'u').test(protocol);
}

/** Prova do evento no bloco `prova_evento` (open_notas_br v2) ou no corpo da Focus. */
export function cancellationProofFromRaw(type: DocumentKind, raw: Record<string, unknown> | undefined): CancellationEventProof | null {
  const body = record(raw) ?? {};
  const digits = FISCAL_MODEL_INFO[type].protocolDigits;
  const evento = record(body.prova_evento);
  if (evento) {
    if (digits === null) {
      const at = iso(evento.dhProc) ?? iso(evento.dhRegEvento);
      if (at === null) return null;
      const protocol = text(evento.nProt);
      return { protocol: isModelEventProtocol(type, protocol) ? protocol : null, registeredAt: at };
    }
    if (text(evento.tpEvento) !== CANCEL_EVENT_TYPE) return null;
    const protocol = text(evento.nProt);
    const cStat = text(evento.cStat);
    const at = iso(evento.dhRegEvento);
    if (!isModelEventProtocol(type, protocol) || cStat === undefined || !EVENT_REGISTERED.has(cStat) || at === null) return null;
    return { protocol, registeredAt: at };
  }
  // Focus: o protocolo do evento vem em `numero_protocolo` (o adaptador o lê do XML do evento quando falta no corpo).
  const status = text(body.status);
  const focusProtocol = text(body.numero_protocolo);
  if (status === 'cancelado' && isModelEventProtocol(type, focusProtocol)) {
    return { protocol: focusProtocol, registeredAt: iso(body.data_evento_cancelamento) };
  }
  return null;
}

/** Prova num resultado de CONSULTA: só quando o emissor diz `cancelada` E a prova do evento confere. */
export function cancellationProofFromOutcome(type: DocumentKind, outcome: Pick<ProviderOutcome, 'status' | 'raw'>): CancellationEventProof | null {
  if (outcome.status !== 'cancelada') return null;
  return cancellationProofFromRaw(type, outcome.raw);
}

/** Prova na resposta do PEDIDO de cancelamento: evento registrado + nota cancelada + protocolo do modelo. */
export function cancellationProofFromEvent(
  type: DocumentKind,
  event: Pick<ProviderEventOutcome, 'status' | 'protocol' | 'registeredAt' | 'raw'> & { documentStatus: CanonicalFiscalStatus },
): CancellationEventProof | null {
  if (event.status !== 'registrado' || event.documentStatus !== 'cancelada') return null;
  const digits = FISCAL_MODEL_INFO[type].protocolDigits;
  const protocol = text(event.protocol);
  const registeredAt = iso(event.registeredAt);
  if (digits === null) {
    if (registeredAt === null && !isModelEventProtocol(type, protocol)) return null;
    return { protocol: isModelEventProtocol(type, protocol) ? protocol : null, registeredAt };
  }
  if (!isModelEventProtocol(type, protocol)) return null;
  return { protocol, registeredAt };
}
