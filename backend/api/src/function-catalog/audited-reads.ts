/**
 * F7-FIX-SEG-2 (SEG2-2): as consultas em que registrar a leitura é OBRIGATÓRIO, porque entregam arquivo, documento ou dado pessoal. São exceção
 * ao somente leitura do despacho, e só para as tabelas de `TRAIL_TABLES`: qualquer outra gravação desfaz tudo (`database/pool/context-pool.ts`).
 * Sem o registro, a rota não entrega nada.
 *
 * O vigia (`tests/f7-despacho-interno.integration.test.ts`) roda todas as consultas do catálogo e reprova a que gravar fora daqui.
 */
export const AUDITED_READS: ReadonlySet<string> = new Set([
  'GET /api/audit/export.csv',
  // LGPD: a entrega dos dados do titular é registrada, sem os dados.
  'GET /api/parties/:id/personal-data',
  // Link do DANFE, do XML e do pacote do mês.
  'GET /api/fiscal/v2/files/:fileId/download',
  'GET /api/fiscal/v2/received/:id/downloads/:fileId',
  'GET /api/fiscal/v2/exports/:id/download',
  'POST /api/fiscal/v2/documents/download-selection',
  // Relatório em arquivo: além da trilha, `report_exports` guarda quem levou o quê e o resumo do arquivo.
  'GET /api/reports/library/:key/export',
  'GET /api/reports/definitions/:id/export',
  'GET /api/reports/exports/:id/download',
]);

/**
 * A consulta à agenda do Google fala com outro sistema. Renovar o acesso vencido e registrar a chamada são manutenção do servidor, não do pedido:
 * só essas duas gravações saem do somente leitura (`integration-connections/drizzle-integration-oauth.repository.ts`), e só nestas tabelas.
 */
export const EXTERNAL_READ_TABLES: ReadonlySet<string> = new Set(['integration_oauth_audit_events', 'integration_oauth_grants']);
