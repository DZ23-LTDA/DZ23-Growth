/**
 * F4-D1: porta de provedor fiscal v2, estado canônico e mapeamento de status. Os adaptadores (Focus NFe
 * na D2, `open_notas_br` na D3) e o registro que escolhe o provedor (`registry.ts`, junção D2/D3) entram
 * nas tarefas seguintes; este módulo não faz chamada de rede nem toca no banco.
 */
export * from './fiscal-provider.port.js';
export * from './provider-errors.js';
export * from './status-mapping.js';
