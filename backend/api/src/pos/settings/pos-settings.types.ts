import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';

/**
 * Correção O8 (P-D7-c): Configurações › Caixa, sobre a tabela `pos_settings` da F5-D1 (uma linha por empresa; sem linha =
 * padrão). Só três campos são desta tela: venda offline, fechamento cego e formato da etiqueta de balança. A taxa do cartão
 * (`card_fee_ppm`) é da conciliação (D5) e não muda por aqui. Não há coluna de versão: `updated_at` é a versão (o gatilho
 * `f5_pos_settings_guard` grava `now()` a cada UPDATE), lida com os microssegundos do banco.
 */
export type PosSettingsScope = { tenantId: string; companyId: string; businessUnitIds?: string[] };

/**
 * Etiqueta de balança EAN-13 com prefixo "2" (13 dígitos: posição 0 = o "2", 1–11 = código e valor, 12 = verificador).
 * O mesmo objeto do leitor da tela (`src/components/pos/scale-label.ts`, `ScaleLabelFormat`).
 */
export interface ScaleLabelFormat {
  kind: 'preco' | 'peso';
  codeStart: number;
  codeLength: number;
  valueStart: number;
  valueLength: number;
}

export interface PosSettings {
  offlineSalesEnabled: boolean;
  blindClosing: boolean;
  /** `null` = o padrão da tela (preço, código 1–5, valor 7–11). */
  scaleLabelFormat: ScaleLabelFormat | null;
  /** Versão (ISO com microssegundos); `null` = nada gravado ainda para a empresa. */
  updatedAt: string | null;
}

export interface PosSettingsInput {
  offlineSalesEnabled: boolean;
  blindClosing: boolean;
  scaleLabelFormat: ScaleLabelFormat | null;
  /** O `updatedAt` lido (`null` quando a empresa ainda não tinha linha). */
  expectedUpdatedAt: string | null;
}

/** Linha como o repositório lê (formato da etiqueta ainda em texto). */
export interface PosSettingsRow {
  offlineSalesEnabled: boolean;
  blindClosing: boolean;
  scaleLabelFormat: string | null;
  updatedAt: string;
}

export type PosSettingsValues = Omit<PosSettingsRow, 'updatedAt'>;

export type PosSettingsAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;
export type PosSettingsActorContext = { scope: PosSettingsScope; actorId: string; audit: PosSettingsAuditWriter };

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem em português com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

export type PosSettingsErrorCode = 'POS_SETTINGS_STALE' | 'POS_SETTINGS_INVALID';

const ERRORS: Record<PosSettingsErrorCode, { status: number; message: string }> = {
  POS_SETTINGS_STALE: {
    status: 409,
    message: 'As configurações do caixa foram alteradas por outra pessoa depois que você abriu a tela. Atualize a tela e grave de novo.',
  },
  POS_SETTINGS_INVALID: { status: 422, message: 'Configurações do caixa fora das regras. Confira os campos e grave de novo.' },
};

export class PosSettingsError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: PosSettingsErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'PosSettingsError';
    this.statusCode = ERRORS[code].status;
  }
}

export const POS_SETTINGS_ERROR_CODES = Object.keys(ERRORS) as PosSettingsErrorCode[];

export function posSettingsErrorStatus(code: PosSettingsErrorCode): number {
  return ERRORS[code].status;
}
