import type { WorkspaceRecordData } from './workspace-records.types.js';

/**
 * F1-FIX11/F1-FIX12 item 8: quais módulos a empresa ligou é leitura de todo membro ativo. Quem não
 * vê configurações recebe só o estado de cada módulo — id, módulo e ligado/desligado —, sem as
 * configurações do módulo nem o layout. Mesma projeção em `GET /api/modules` e no card de módulos
 * do Início (`/api/dashboard/summary`).
 */
export function projectModuleStates(records: readonly WorkspaceRecordData[]): WorkspaceRecordData[] {
  return records.flatMap((record) => (
    record.recordType === 'module_state' && typeof record.id === 'string' && typeof record.moduleId === 'string' && typeof record.enabled === 'boolean'
      ? [{ id: record.id, recordType: 'module_state', moduleId: record.moduleId, enabled: record.enabled }]
      : []
  ));
}
