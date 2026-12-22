/**
 * FIX-O7 (P-e): configuração do estoque da empresa (`public.inventory_settings`, tabela da F5-B1, uma linha por empresa):
 *   - `reserveOnSalesOrder`: reservar o estoque no pedido de venda de Vendas (lido pela B8, `sales-inventory.adapter.ts`);
 *   - `expiryAlertDays`: antecedência do alerta de validade (1 a 365; lido pela rotina da B3, `lots/expiry-alerts.job.ts`).
 * Sem linha gravada vale o padrão (não reserva, 30 dias) e a versão 0.
 *
 * Versão (`version`): marca opaca da última gravação, em microssegundos de `updated_at` (o gatilho
 * `inventory_settings_guard` grava `now()` a cada UPDATE). Quem grava manda a versão que viu (`expectedVersion`); outra no banco
 * → 409 INVENTORY_SETTINGS_CONCURRENT_UPDATE. Sem coluna nova (decisão do FIX-O7: a tabela já existe; nenhuma migração).
 */
export type InventorySettingsScope = { tenantId: string; companyId: string };

export interface InventorySettings {
  reserveOnSalesOrder: boolean;
  expiryAlertDays: number;
  version: number;
}

export interface InventorySettingsPatch {
  reserveOnSalesOrder?: boolean;
  expiryAlertDays?: number;
}

export const DEFAULT_INVENTORY_SETTINGS: InventorySettings = Object.freeze({ reserveOnSalesOrder: false, expiryAlertDays: 30, version: 0 });
export const EXPIRY_ALERT_DAYS_MIN = 1;
export const EXPIRY_ALERT_DAYS_MAX = 365;

export type InventorySettingsErrorCode = 'INVENTORY_SETTINGS_INVALID' | 'INVENTORY_SETTINGS_PATCH_EMPTY' | 'INVENTORY_SETTINGS_CONCURRENT_UPDATE';

const ERRORS: Record<InventorySettingsErrorCode, { status: number; message: string }> = {
  INVENTORY_SETTINGS_INVALID: {
    status: 422,
    message: `Configuração do estoque fora das regras: os dias de alerta de validade vão de ${EXPIRY_ALERT_DAYS_MIN} a ${EXPIRY_ALERT_DAYS_MAX} e "reservar no pedido de venda" é sim ou não.`,
  },
  INVENTORY_SETTINGS_PATCH_EMPTY: { status: 400, message: 'Nada para alterar: envie "reservar no pedido de venda" ou os dias de alerta de validade.' },
  INVENTORY_SETTINGS_CONCURRENT_UPDATE: {
    status: 409,
    message: 'Outra pessoa mudou as configurações do estoque depois que você abriu a tela. Atualize a tela e faça a mudança de novo.',
  },
};

export class InventorySettingsError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: InventorySettingsErrorCode, message?: string) {
    super(message ?? ERRORS[code].message);
    this.name = 'InventorySettingsError';
    this.statusCode = ERRORS[code].status;
  }
}

export const INVENTORY_SETTINGS_ERROR_CODES = Object.keys(ERRORS) as InventorySettingsErrorCode[];

export function inventorySettingsErrorStatus(code: InventorySettingsErrorCode): number {
  return ERRORS[code].status;
}
