/**
 * F4-F2 (REQ-F4-013): tipos, portas e erros da manifestação do destinatário da NF-e recebida. Regras e fontes em
 * `manifestation-rules.ts`; serviço em `manifestation.service.ts`.
 */

import type { FiscalEnvironment, FiscalProviderId, ManifestKind, ProviderEventOutcome } from '../providers/fiscal-provider.port.js';
import type { ManifestAlertThreshold } from './manifestation-rules.js';
import type { ReceivedDocument, ReceivedRow, ReceivedScope } from './received.types.js';

export const MANIFESTATION_RESULTS = ['registrado', 'rejeitado', 'situacao_incerta', 'nao_enviado'] as const;
export type ManifestationResult = (typeof MANIFESTATION_RESULTS)[number];

/** Linha gravada (só-inserção): uma por tentativa, com o resultado. */
export interface ManifestationRecord {
  id: string;
  tenantId: string;
  companyId: string;
  receivedId: string;
  kind: ManifestKind;
  eventType: string;
  sequence: number;
  result: ManifestationResult;
  protocol: string | null;
  registeredAt: string | null;
  justification: string | null;
  rejectionCode: string | null;
  rejectionMessage: string | null;
  providerId: FiscalProviderId;
  environment: FiscalEnvironment;
  dueDate: string | null;
  deadlineSource: string | null;
  idempotencyKeyHash: string;
  requestHash: string;
  actorId: string;
  actorKind: 'pessoa' | 'sistema';
  automatic: boolean;
  createdAt: string;
}

/** O que a API mostra (sem escopo nem hashes). */
export interface ManifestationView {
  id: string;
  receivedId: string;
  kind: ManifestKind;
  eventType: string;
  sequence: number;
  result: ManifestationResult;
  protocol: string | null;
  registeredAt: string | null;
  justification: string | null;
  rejection: { code: string; message: string | null } | null;
  providerId: FiscalProviderId;
  environment: FiscalEnvironment;
  dueDate: string | null;
  deadlineSource: string | null;
  actorId: string;
  actorKind: 'pessoa' | 'sistema';
  automatic: boolean;
  createdAt: string;
  /** XML do evento guardado no arquivo fiscal (só no histórico); null = ainda não guardado. */
  xmlFileId?: string | null;
}

export interface ManifestationPreview {
  allowed: boolean;
  code?: FiscalManifestationErrorCode;
  reason?: string;
  kind: ManifestKind;
  eventType: string;
  /** nSeqEvento que o pedido terá. */
  sequence: number;
  /** Último dia (AAAA-MM-DD, fuso do estabelecimento); null = sem regra com fonte (não bloqueia). */
  dueDate: string | null;
  deadlineSource: string;
  requiresJustification: boolean;
  justification: { min: number; max: number } | null;
  consequences: string[];
  previewHash: string;
}

export interface ManifestInput {
  kind: ManifestKind;
  justification?: string;
  previewHash: string;
  idempotencyKey: string;
}

export interface ManifestResult {
  received: ReceivedDocument;
  manifestation: ManifestationView;
  /** Mesma chave e mesmo pedido: devolve o resultado gravado sem falar de novo com o emissor. */
  replay: boolean;
}

export interface ManifestationDeadlineItem {
  receivedId: string;
  establishmentId: string;
  accessKey: string;
  kind: ManifestKind;
  dueDate: string;
  source: string;
}

export interface ManifestationAlert {
  id: string;
  receivedId: string;
  thresholdDays: ManifestAlertThreshold;
  dueDate: string;
  createdAt: string;
  title: string;
  accessKey: string;
  issuerName: string | null;
}

export interface ManifestationAlertRow {
  id: string;
  tenantId: string;
  companyId: string;
  receivedId: string;
  thresholdDays: ManifestAlertThreshold;
  dueDate: string;
  createdAt: string;
  createdBy: string;
}

export interface ReceivedSettings {
  establishmentId: string;
  autoAcknowledge: boolean;
  decidedBy: string | null;
  decidedAt: string | null;
}

export interface ReceivedSettingsView extends ReceivedSettings {
  /** Prévia para trocar o estado atual (ligar se desligada; desligar se ligada). */
  previewHash: string;
  /** Ligar a ciência automática é decisão da dona (PEND-34). */
  pendency: 'PEND-34';
}

/** Nota recebida com o fuso do estabelecimento (para a data civil dos prazos). */
export type ReceivedWithZone = ReceivedRow & { timeZone: string };

/** A nota a manifestar no emissor: SEMPRE o emissor e o ambiente que entregaram a nota. */
export interface ReceivedManifestTarget {
  receivedId: string;
  establishmentId: string;
  accessKey: string;
  providerId: FiscalProviderId;
  environment: FiscalEnvironment;
}

/** Porta do emissor para a manifestação (o roteador da D5 implementa em `manifestation-sender.ts`). */
export interface ReceivedManifestSender {
  send(scope: ReceivedScope, target: ReceivedManifestTarget, req: { kind: ManifestKind; justification?: string }): Promise<ProviderEventOutcome>;
  /**
   * XML do evento registrado (procEventoNFe). Opcional: o contrato do `open_notas_br` ainda não publicou a rota
   * (PEND nova); sem ela, ou devolvendo null, o XML fica pendente e a rotina `prazos-manifestacao` tenta de novo.
   */
  eventXml?(scope: ReceivedScope, target: ReceivedManifestTarget, req: { kind: ManifestKind; sequence: number; protocol: string }): Promise<Uint8Array | null>;
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  FISCAL_MANIFEST_NOT_ALLOWED: {
    status: 409,
    message: 'Esta manifestação não cabe nesta nota agora (só NF-e; ciência e desconhecimento não valem em nota cancelada ou denegada; ciência não vem depois da manifestação conclusiva).',
  },
  FISCAL_MANIFEST_DEADLINE_PASSED: { status: 409, message: 'O prazo legal desta manifestação já passou. Veja o prazo e a fonte; fale com o contador sobre como seguir.' },
  FISCAL_MANIFEST_ALREADY_REGISTERED: { status: 409, message: 'Esta nota já está com esta manifestação registrada. Nada foi enviado.' },
  FISCAL_MANIFEST_SEQUENCE_EXHAUSTED: {
    status: 409,
    message: 'Este evento já foi registrado 2 vezes nesta nota, o máximo da legislação (Ajuste SINIEF 07/05 cl. 15-C § 2º). Nada foi enviado.',
  },
  FISCAL_MANIFEST_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de envio já foi usada em outro pedido de manifestação. Atualize a tela e confira a situação da nota.',
  },
  FISCAL_MANIFEST_PREVIEW_STALE: { status: 409, message: 'A nota mudou depois da prévia da manifestação. Abra a prévia de novo, confira o prazo e confirme.' },
  FISCAL_MANIFEST_CONCURRENT: { status: 409, message: 'Outra manifestação desta nota foi registrada ao mesmo tempo. Atualize a tela para ver a situação.' },
  FISCAL_MANIFEST_JUSTIFICATION_REQUIRED: {
    status: 422,
    message: 'A operação não realizada exige justificativa de 15 a 255 caracteres, sem caracteres de controle (NT 2020.001, regra H01).',
  },
  FISCAL_MANIFEST_JUSTIFICATION_NOT_ALLOWED: {
    status: 422,
    message: 'Só a operação não realizada leva justificativa (NT 2020.001, campo xJust). Tire a justificativa e confirme de novo.',
  },
  FISCAL_MANIFEST_KEY_INVALID: { status: 400, message: 'Chave de envio inválida: use de 16 a 128 caracteres.' },
  FISCAL_MANIFEST_PERSON_REQUIRED: {
    status: 403,
    message: 'Manifestação conclusiva só por uma pessoa com permissão, com prévia e confirmação. Nenhuma rotina confirma, desconhece ou recusa nota sozinha.',
  },
  FISCAL_MANIFEST_REJECTED: { status: 422, message: 'A autoridade recusou a manifestação. A nota continua como estava.' },
  FISCAL_MANIFEST_NOT_SENT: {
    status: 503,
    message: 'O pedido de manifestação não chegou ao emissor fiscal. Nada mudou na nota; confira a conexão fiscal e tente de novo com a mesma chave.',
  },
  FISCAL_RECEIVED_SETUP_PREVIEW_STALE: {
    status: 409,
    message: 'A configuração mudou depois da prévia (ou a prévia não confere). Abra a configuração de novo e confirme.',
  },
} as const;

export type FiscalManifestationErrorCode = keyof typeof ERRORS;
export const FISCAL_MANIFESTATION_ERROR_CODES = Object.keys(ERRORS) as FiscalManifestationErrorCode[];

export function fiscalManifestationErrorStatus(code: FiscalManifestationErrorCode): number {
  return ERRORS[code].status;
}

export function fiscalManifestationErrorMessage(code: FiscalManifestationErrorCode): string {
  return ERRORS[code].message;
}

export class FiscalManifestationError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FiscalManifestationErrorCode, readonly details?: Record<string, unknown>, message?: string) {
    super(message ?? ERRORS[code].message);
    this.name = 'FiscalManifestationError';
    this.statusCode = ERRORS[code].status;
  }
}
