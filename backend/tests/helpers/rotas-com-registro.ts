import type { SeedRow, SeedScope } from './semeador-do-esquema.js';

/*
 * De que tabela sai o identificador de cada rota. A chave é o começo do caminho, até o primeiro parâmetro; vale para todas as rotas
 * que começam assim. A lista de rotas NÃO está aqui: ela sai do próprio registro do servidor, e rota nova com identificador que não
 * caia em `RECORDS` nem em `WITHOUT_RECORD` reprova o teste.
 */
export interface RecordSource {
  table: string;
  /** Coluna que aparece no endereço (padrão: `id`). */
  column?: string;
  values?: (scope: SeedScope) => SeedRow;
  /** Segundo identificador do caminho, filho do primeiro: nome do parâmetro → tabela e a coluna que aponta para o pai. */
  children?: Readonly<Record<string, { table: string; parent: string }>>;
}

const workspace = (resource: string, recordType?: string): RecordSource => ({
  table: 'workspace_records',
  values: (scope) => ({
    resource,
    data: { name: 'Registro sintético', title: 'Registro sintético', ownerId: scope.userId, assigneeId: scope.userId, status: 'open', ...(recordType ? { recordType } : {}), ...(resource === 'agents' ? { type: 'atendimento', autonomy: 'supervisionada', active: true } : {}), ...(scope.businessUnitId ? { businessUnitId: scope.businessUnitId } : {}) },
  }),
});
const table = (name: string, more: Omit<RecordSource, 'table'> = {}): RecordSource => ({ table: name, ...more });
const establishment = table('company_establishments');
const member = table('company_memberships', { column: 'user_id' });

export const RECORDS: Readonly<Record<string, RecordSource>> = {
  '/api/access/members/:userId': member,
  '/api/access/profiles/:id': table('access_profiles', { values: () => ({ is_system: false, preset_key: null }) }),
  '/api/access/second-factor-people/:userId': member,
  '/api/access/second-factor-requests/:id': table('auth_second_factor_requests'),
  '/api/agent-tool-operations/:operationId': table('agent_tool_operations'),
  '/api/agents/:agentId': workspace('agents'),
  '/api/agents/:id': workspace('agents'),
  '/api/appointments/:id': table('appointments'),
  '/api/appointments/professionals/:memberId': member,
  '/api/appointments/time-off/:id': table('professional_time_off'),
  '/api/assets/:id': table('tenant_assets', { values: () => ({ purpose: 'attachment' }) }),
  '/api/automation/rules/:id': workspace('automations', 'automation_rule'),
  '/api/automations/:id': workspace('automations'),
  '/api/business-units/:unitId': table('business_units'),
  '/api/calendar/:id': workspace('calendar'),
  '/api/card-reconciliation/files/:id': table('card_acquirer_files'),
  '/api/card-reconciliation/matches/:id': table('card_reconciliation_matches'),
  '/api/catalog/categories/:id': table('catalog_categories'),
  '/api/catalog/items/:id': table('catalog_items'),
  '/api/commission-rules/:id': table('commission_rules'),
  '/api/commissions/payouts/:id': table('commission_payouts'),
  '/api/companies/:id': table('companies'),
  '/api/crm/opportunities/:id': table('crm_opportunities'),
  '/api/crm/pipelines/:id': table('crm_pipelines'),
  '/api/crm/stages/:id': table('crm_stages'),
  '/api/developer/api-keys/:id': table('developer_api_keys'),
  '/api/developer/webhooks/:id': workspace('modules', 'developer_webhook'),
  '/api/documents/:documentId': table('tenant_documents'),
  '/api/documents/:id': workspace('documents'),
  '/api/documents/shares/:shareId': table('document_shares'),
  '/api/documents/uploads/:uploadSessionId': table('document_upload_sessions'),
  '/api/establishments/:id': establishment,
  '/api/finance/bank-accounts/:id': table('fin_bank_accounts', { children: { batchId: { table: 'fin_statement_pdf_batches', parent: 'bank_account_id' } } }),
  '/api/finance/bank-connections/:id': table('fin_bank_connections'),
  '/api/finance/categories/:id': table('fin_categories'),
  '/api/finance/charges/:id': table('fin_charges'),
  '/api/finance/cost-centers/:id': table('fin_cost_centers'),
  '/api/finance/dda/:id': table('fin_dda_boletos'),
  '/api/finance/documents/:id': table('fin_documents', { children: { attachmentId: { table: 'fin_document_attachments', parent: 'document_id' } } }),
  '/api/finance/dre-layouts/:id': table('fin_dre_layouts'),
  '/api/finance/installments/:id': table('fin_installments'),
  '/api/finance/late-facts/:id': table('fin_late_facts'),
  '/api/finance/parties/:id': table('parties'),
  '/api/finance/payment-batches/:id': table('fin_payment_batches'),
  '/api/finance/payment-notices/:chargeId': table('fin_charges'),
  '/api/finance/refund-notices/:noticeId': table('fin_refund_notices'),
  '/api/finance/pix-mandates/:id': table('fin_pix_mandates'),
  '/api/finance/reconciliation-rules/:id': table('fin_reconciliation_rules'),
  '/api/finance/reconciliations/:id': table('fin_reconciliations'),
  '/api/finance/recurrences/:id': table('fin_recurrences'),
  '/api/finance/settlements/:id': table('fin_settlements'),
  '/api/finance/transfers/:id': table('fin_transfers'),
  '/api/finance/unapplied-payments/:id': table('fin_unapplied_payments'),
  '/api/financial-documents/:id': workspace('financial-documents'),
  '/api/fiscal/documents/:id': table('fiscal_documents'),
  '/api/fiscal/profile/:establishmentId': establishment,
  '/api/fiscal/v2/auto-issue/:establishmentId': establishment,
  '/api/fiscal/v2/auto-issue/pendings/:id': table('fiscal_auto_issue_pendings'),
  '/api/fiscal/v2/carrier-settings/:establishmentId': establishment,
  '/api/fiscal/v2/certificates/:establishmentId': establishment,
  '/api/fiscal/v2/dce/declarations/:id': table('fiscal_content_declarations'),
  '/api/fiscal/v2/delivery-settings/:establishmentId': establishment,
  '/api/fiscal/v2/documents/:id': table('fiscal_documents'),
  '/api/fiscal/v2/exports/:id': table('fiscal_batch_exports'),
  '/api/fiscal/v2/files/:fileId': table('fiscal_document_files'),
  '/api/fiscal/v2/fleet/drivers/:id': table('transport_drivers'),
  '/api/fiscal/v2/fleet/vehicles/:id': table('transport_vehicles'),
  '/api/fiscal/v2/gas/contracts/:contractId': table('sales_contracts'),
  '/api/fiscal/v2/gas/units/:id': table('fiscal_gas_units'),
  '/api/fiscal/v2/manifests/:id': table('fiscal_manifests'),
  '/api/fiscal/v2/received/:id': table('fiscal_received_documents', { children: { fileId: { table: 'fiscal_document_files', parent: 'received_id' } } }),
  '/api/fiscal/v2/received/settings/:establishmentId': establishment,
  '/api/fiscal/v2/returns/:id': table('fiscal_return_requests'),
  '/api/fiscal/v2/sale-note-marks/:id': table('fiscal_sale_note_marks'),
  '/api/fiscal/v2/telecom/product-profiles/:productId': table('catalog_items'),
  '/api/fiscal/v2/telecom/subscribers/:contractId': table('sales_contracts'),
  '/api/fiscal/v2/transport-services/:id': table('transport_services'),
  '/api/health-score-settings/:id': workspace('health-score-settings'),
  '/api/imports/:id': table('data_import_batches'),
  '/api/inbox/conversations/:id': table('inbox_conversations', { children: { messageId: { table: 'inbox_messages', parent: 'conversation_id' } } }),
  '/api/inbox/holidays/:id': table('inbox_holidays'),
  '/api/inbox/labels/:id': table('inbox_labels'),
  '/api/inbox/macros/:id': table('inbox_macros'),
  '/api/inbox/members/:id': table('inbox_team_members'),
  '/api/inbox/queues/:id': table('inbox_queues'),
  '/api/inbox/teams/:id': table('inbox_teams'),
  '/api/inventory/:id': workspace('inventory'),
  '/api/inventory/v2/blocks/:id': table('inventory_blocks'),
  '/api/inventory/v2/boms/:id': table('inventory_bills_of_materials'),
  '/api/inventory/v2/counts/:id': table('inventory_counts'),
  '/api/inventory/v2/locations/:id': table('inventory_locations'),
  '/api/inventory/v2/lots/:id': table('inventory_lots'),
  '/api/inventory/v2/movements/:id': table('inventory_stock_movements'),
  '/api/inventory/v2/production-orders/:id': table('production_orders'),
  '/api/inventory/v2/reservations/:id': table('inventory_reservations'),
  '/api/inventory/v2/transfers/:id': table('inventory_transfers'),
  '/api/knowledge/:id': workspace('knowledge'),
  '/api/modules/:id': workspace('modules'),
  '/api/observability/incidents/:id': table('observability_incidents'),
  '/api/observability/integrations/:id': table('observability_integrations'),
  '/api/parties/:id': table('parties'),
  '/api/pos/advanced/operators/:id': workspace('pos-operators'),
  '/api/pos/advanced/quotes/:id': table('sales_documents', { values: () => ({ kind: 'orcamento', origin: 'pdv' }) }),
  '/api/pos/advanced/suspended/:id': workspace('pos-suspended-sales'),
  '/api/pos/registers/:id': table('pos_cash_registers'),
  '/api/pos/sales/:id': table('pos_sales'),
  '/api/pos/v2/devices/:id': table('pos_devices', { column: 'device_id' }),
  '/api/pos/v2/offline-sales/:id': table('pos_offline_sales'),
  '/api/pos/v2/sales/:id': table('pos_sales'),
  '/api/pos/v2/shifts/:id': table('pos_cash_registers'),
  '/api/pos/v2/tef/shifts/:shiftId': table('pos_cash_registers'),
  '/api/pos/v2/tef/transactions/:id': table('pos_card_transactions'),
  '/api/pos/v2/terminals/:id': table('pos_terminals'),
  '/api/price-lists/:id': table('price_lists'),
  '/api/privacy/legal-holds/:id': table('privacy_legal_holds'),
  '/api/privacy/subject-requests/:id': table('privacy_subject_requests', { children: { doubtId: { table: 'privacy_erase_doubts', parent: 'request_id' } } }),
  '/api/projects/:id': workspace('projects'),
  '/api/purchases/:id': workspace('purchases'),
  '/api/purchases/orders/:id': table('purchase_orders'),
  '/api/purchases/quotations/:id': table('purchase_quotations'),
  '/api/purchases/receipts/:id': table('purchase_receipts'),
  '/api/purchases/returns/:id': table('purchase_returns'),
  '/api/purchases/xml-entries/:receivedDocumentId': table('fiscal_received_documents'),
  '/api/recurring-contracts/:id': table('sales_contracts', { children: { cycleId: { table: 'sales_contract_billings', parent: 'contract_id' } } }),
  '/api/reports/:id': workspace('reports'),
  '/api/reports/definitions/:id': table('report_definitions'),
  '/api/reports/exports/:id': table('report_exports'),
  '/api/reports/schedules/:id': table('report_schedules'),
  '/api/reports/views/:id': table('report_saved_views'),
  '/api/sales/:saleId': table('sales_documents', { values: () => ({ kind: 'venda', status: 'confirmada' }) }),
  '/api/sales/contracts/:id': table('sales_contracts', { children: { adjId: { table: 'sales_contract_adjustments', parent: 'contract_id' } } }),
  '/api/sales/documents/:id': table('sales_documents'),
  '/api/sales/pending-stock-outputs/:saleId': table('sales_documents', { values: () => ({ kind: 'venda', status: 'confirmada' }) }),
  '/api/sales/pending-stock-returns/:returnId': table('fiscal_return_requests'),
  '/api/salespeople/:id': table('salespeople'),
  '/api/service-orders/:id': table('service_orders', {
    children: { attachmentId: { table: 'service_order_attachments', parent: 'service_order_id' }, entryId: { table: 'service_order_labor_entries', parent: 'service_order_id' } },
  }),
  '/api/service-orders/checklist-templates/:id': table('service_order_checklist_templates'),
  '/api/tasks/:id': workspace('tasks'),
  '/api/users/:id': member,
  '/api/whatsapp/:id': workspace('whatsapp'),
};

/** Caminhos cujo parâmetro não é o identificador de um registro da empresa, e por quê. */
export const WITHOUT_RECORD: Readonly<Record<string, string>> = {
  '/api/audit/records/:resource': 'nome do recurso; o histórico de cada registro tem teste próprio (audit-record-history)',
  '/api/automation/templates/:templateKey': 'chave de um modelo do catálogo do produto',
  '/api/fiscal/v2/tax-rules/:ruleId': 'regra do catálogo fiscal do produto, sem empresa',
  '/api/imports/templates/:file': 'arquivo de exemplo do produto',
  '/api/inbox/channels/:channel': 'nome do canal',
  '/api/integration-connections/:providerId': 'nome do provedor; a conexão é a da própria empresa',
  '/api/integration-oauth/:providerId': 'nome do provedor; a autorização é a da própria empresa',
  '/api/integrations/providers/:id': 'nome do provedor',
  '/api/lookups/cep/:cep': 'consulta pública de endereço',
  '/api/lookups/cnpj/:cnpj': 'consulta pública de empresa',
  '/api/lookups/fiscal-codes/:type': 'tabela oficial de códigos',
  '/api/lookups/holidays/:year': 'calendário público',
  '/api/onboarding/missions/:id': 'chave de uma missão do catálogo do produto; o progresso é o da própria empresa',
  '/api/parties/by-document/:document': 'CPF ou CNPJ digitado; pessoa fora do alcance tem teste próprio (parties-endpoint)',
  '/api/public-lookups/barcodes/:code': 'consulta pública de código de barras',
  '/api/reports/library/:key': 'chave de um relatório pronto',
  '/api/reports/metrics/:key': 'chave de um indicador',
};

const WORKING_CATALOG = 'cadastro da empresa, sem dono por registro: quem só tem os seus lê para trabalhar; mudar é recusado';
/** "Só os seus" não recorta a leitura aqui, e por quê. Começo do caminho. A mudança continua conferida: nada pode ser alterado. */
export const NO_OWNER: Readonly<Record<string, string>> = {
  '/api/access/members/:userId': 'equipe: área da empresa inteira, a marca não é oferecida em usuários',
  '/api/users/:id': 'equipe: área da empresa inteira, a marca não é oferecida em usuários',
  'GET /api/business-units/:unitId': WORKING_CATALOG,
  'GET /api/finance/dre-layouts/:id': 'modelo do demonstrativo, da empresa: sem valores',
  '/api/pos/v2/devices/:id': 'aparelho do caixa: cadastro da empresa, que a lista mostra a quem vende; desativar é recusado',
  '/api/companies/:id': 'a própria empresa da sessão',
  '/api/reports/:id': 'modelo de relatório da empresa: todo membro lê; os números saem de cada área, com a regra dela',
  '/api/health-score-settings/:id': 'configuração da empresa: todo membro lê',
  '/api/catalog/categories/:id': WORKING_CATALOG,
  '/api/commission-rules/:id': 'regra para todos os vendedores; a de um vendedor só ele vê (pricing-endpoint)',
  '/api/finance/categories/:id': WORKING_CATALOG,
  '/api/finance/cost-centers/:id': `${WORKING_CATALOG}; o recorte é pelos centros do perfil`,
  '/api/price-lists/:id': WORKING_CATALOG,
  '/api/salespeople/:id': WORKING_CATALOG,
};

/** Listas que mostram registro de outra pessoa (`soOsSeus`) ou de outra unidade (`unidadeUm`) por regra, e por quê. */
export const OPEN_LIST: Readonly<Record<string, string>> = {
  'soOsSeus GET /api/crm/pipelines': 'funis e etapas: cadastro da empresa; as oportunidades seguem o dono',
  'soOsSeus GET /api/finance/dre-layouts': 'modelo do demonstrativo, da empresa: sem valores',
  'soOsSeus GET /api/inbox/queues': WORKING_CATALOG,
  'soOsSeus GET /api/inbox/teams': WORKING_CATALOG,
  'soOsSeus GET /api/inbox/labels': WORKING_CATALOG,
  'soOsSeus GET /api/inbox/macros': WORKING_CATALOG,
  'unidadeUm GET /api/audit': 'trilha da empresa inteira, para quem tem a permissão de auditoria; "só os seus" vê a própria',
  'unidadeUm GET /api/audit/export.csv': 'a mesma trilha, em arquivo',
};

const MOVED = 'caminho desligado: 410 para todos, sem ler o registro';
const OLD_FISCAL = 'emissão antiga: sem o módulo ativo responde 409 para todos, antes de ler o registro';
const NO_ITEMS = 'lista do que pende do registro, vazia na semente: a do inexistente também é vazia';
const NOT_THAT_MODEL = 'a nota da semente não é desse modelo: 404 ou recusa para todos';
const NOT_MIRRORED = 'venda do caixa ainda sem par nas Vendas: o mesmo aviso para a inexistente; o dono da venda é conferido em /api/sales/:saleId/fiscal-documents';
const CONFIRM_FIRST = 'pede a confirmação de identidade antes de ler o registro';
const STALE_LIST = 'confere a prévia da lista: sem a prévia certa, a mesma recusa de lista velha para todos; quem completa é provado em vendas-sem-baixa e f6-vendas-devolucoes';
const NOT_HELD = 'o pedido da semente não está guardado: 404 para todos; o guardado, e o 404 de quem só vê os seus, são provados em r27-devolucao-guardada';
const NO_PROVIDER = 'sem provedor ligado, para antes de ler o registro';

/** Rotas em que nem o dono da empresa, com a semente mínima, tira resposta diferente do inexistente, e por quê. */
export const BLIND_PROBE: Readonly<Record<string, string>> = {
  'POST /api/access/second-factor-people/:userId/email-proof': 'quem já comprovou o e-mail recebe a mesma resposta de quem não está na equipe; quem espera é provado em segundo-fator-obrigatorio',
  'POST /api/access/second-factor-requests/:id/resolve': CONFIRM_FIRST,
  'POST /api/pos/registers/:id/close': MOVED,
  'POST /api/pos/registers/:id/reopen': MOVED,
  'POST /api/pos/sales/:id/cancel': MOVED,
  'PATCH /api/calendar/:id': MOVED,
  'PATCH /api/purchases/:id': MOVED,
  'DELETE /api/calendar/:id': MOVED,
  'DELETE /api/purchases/:id': MOVED,
  'POST /api/sales/pending-stock-outputs/:saleId/complete': STALE_LIST,
  'POST /api/sales/pending-stock-returns/:returnId/sales/:saleId/complete': STALE_LIST,
  'POST /api/finance/payment-notices/:chargeId/retry': 'a cobrança da semente não tem aviso parado: 404 para todos; o aviso que existe é provado em payment-webhooks-endpoint',
  'GET /api/fiscal/profile/:establishmentId/release': 'estabelecimento da semente sem perfil fiscal: a mesma resposta "falta o perfil" do inexistente',
  'POST /api/fiscal/v2/returns/:id/preview': NOT_HELD,
  'POST /api/fiscal/v2/returns/:id/issue': NOT_HELD,
  'POST /api/fiscal/v2/returns/:id/cancel': NOT_HELD,
  'GET /api/fiscal/documents/:id': OLD_FISCAL,
  'GET /api/fiscal/documents/:id/artifacts/:kind': OLD_FISCAL,
  'POST /api/fiscal/documents/:id/refresh': OLD_FISCAL,
  'POST /api/fiscal/documents/:id/cancel': OLD_FISCAL,
  'GET /api/finance/parties/:id/titles': NO_ITEMS,
  'GET /api/recurring-contracts/:id/cycles/:cycleId/fiscal-documents': NO_ITEMS,
  'GET /api/pos/sales/:id/fiscal-documents': NO_ITEMS,
  'GET /api/fiscal/v2/documents/:id/settlement-links': NO_ITEMS,
  'GET /api/appointments/professionals/:memberId/working-hours': NO_ITEMS,
  'GET /api/appointments/professionals/:memberId/time-off': NO_ITEMS,
  'GET /api/agents/:agentId/tools': NO_ITEMS,
  'GET /api/inbox/queues/:id/business-hours': NO_ITEMS,
  'GET /api/inbox/queues/:id/holidays': NO_ITEMS,
  'GET /api/fiscal/v2/documents/:id/mdfe': NOT_THAT_MODEL,
  'POST /api/finance/payment-batches/:id/send': NO_PROVIDER,
  'POST /api/pos/v2/tef/transactions/:id/cancel': NO_PROVIDER,
  'POST /api/finance/documents/:id/attachments': 'o arquivo vem em multipart, conferido antes do documento',
  'POST /api/pos/sales/:id/fiscal-documents/preview': NOT_MIRRORED,
  'POST /api/pos/sales/:id/fiscal-documents': NOT_MIRRORED,
  'POST /api/sales/documents/:id/send-email': NO_PROVIDER,
  'POST /api/pos/v2/devices/:id/sales': 'venda da fila sem internet: a recusada também é guardada e responde 200; o caixa e o turno são conferidos no serviço',
  'GET /api/reports/definitions/:id/export': 'a semente não publica versão do relatório: sem versão, 404 para todos',
  'POST /api/agents/:agentId/tools/:toolName/execute': 'ferramenta nasce desligada: a recusa vem antes de ler o agente',
  'PATCH /api/developer/api-keys/:id': CONFIRM_FIRST,
  'DELETE /api/developer/api-keys/:id': CONFIRM_FIRST,
  'POST /api/developer/api-keys/:id/toggle': CONFIRM_FIRST,
  'POST /api/developer/api-keys/:id/rotate': CONFIRM_FIRST,
  'DELETE /api/fiscal/v2/certificates/:establishmentId': CONFIRM_FIRST,
  'PATCH /api/users/:id': 'registro genérico antigo: usuário se altera pelo vínculo (PATCH /api/users/:id/membership)',
  'DELETE /api/users/:id': 'registro genérico antigo: usuário sai pelo vínculo (PATCH /api/users/:id/membership)',
};

/**
 * Corpo de partida, só onde a validação não conta o que falta. `{id}` é o registro do endereço; `{perfil}`, um perfil da empresa de quem pede.
 */
export const FIRST_BODY: Readonly<Record<string, unknown>> = {
  'PUT /api/access/members/:userId': { profileId: '{perfil}' },
  'POST /api/access/second-factor-requests/:id/resolve': { decision: 'refuse', reason: 'Motivo sintético do teste' },
  'POST /api/parties/:id/roles': { add: ['customer'] },
  'POST /api/crm/opportunities/:id/lose': { reason: 'Motivo sintético do teste' },
  'POST /api/fiscal/profile/:establishmentId/activation/preview': { emissionEnvironment: 'simulacao' },
  'POST /api/fiscal/profile/:establishmentId/activation': { emissionEnvironment: 'simulacao' },
  'POST /api/fiscal/v2/documents/:id/delivery-proof': { deliveredAt: '2027-02-15T12:00:00-03:00', receiverDocument: '11222333000181', receiverName: 'Pessoa sintética', deliveryHash: `${'a'.repeat(27)}=`, deliveryHashAt: '2027-02-15T12:00:00-03:00' },
  'POST /api/fiscal/v2/documents/:id/delivery-proof/cancel': { proofProtocol: '135270000000001' },
  'POST /api/fiscal/v2/gas/units/:id/readings': { previousReadOn: '2027-01-15', readOn: '2027-02-15', nextReadOn: '2027-03-15', previousDec: '1', currentDec: '2', correctionFactorDec: '1' },
  'PUT /api/fiscal/v2/gas/contracts/:contractId/unit': { consumptionClass: '99' },
  'POST /api/service-orders/:id/photos': { mimeType: 'image/png', contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==' },
  'PUT /api/service-orders/:id/checklist': { answers: [{ itemKey: 'item', value: true }] },
  'PATCH /api/finance/reconciliation-rules/:id': { matchText: 'texto sintético' },
  'POST /api/finance/bank-connections/:id/accounts': { links: [{ providerAccountId: 'conta-sintetica', bankAccountId: 'nova' }] },
  'POST /api/finance/reconciliations/:id/undo': { reason: 'Motivo sintético do teste' },
  'POST /api/finance/payment-batches/:id/items/:line/resolve': { outcome: 'nao_pago', reason: 'Motivo sintético do teste' },
  'POST /api/service-orders/:id/transition': { to: 'agendada' },
  'POST /api/sales/contracts/:id/waiting-charge/due-date': { competence: '2027-02', dueDate: '2027-02-15' },
  'POST /api/sales/contracts/:id/hand-charge': { competence: '2027-02', charge: { kind: 'venda', id: '44444444-4444-4444-8444-444444444444' }, thisMonth: false },
  'POST /api/appointments/:id/status': { status: 'confirmado' },
  'POST /api/parties/:id/anonymize': { confirm: true },
  'POST /api/agents/:agentId/tools/:toolName/execute': { payload: { title: 'Tarefa sintética' } },
  'POST /api/inbox/conversations/:id/messages': { direction: 'outbound', body: 'Mensagem sintética' },
  'PUT /api/price-lists/:id/items': { items: [], version: 1 },
  'POST /api/pos/v2/devices/:id/sales': { deviceId: '{id}' },
  'PUT /api/fiscal/v2/delivery-settings/:establishmentId': { autoSendCustomer: true, autoSendAccountant: false, accountantEmail: 'contador@exemplo.test' },
  'PUT /api/fiscal/v2/carrier-settings/:establishmentId': { rntrc: '12345678' },
  'PATCH /api/users/:id/membership': { status: 'active' },
  'PATCH /api/inventory/v2/lots/:id': { expiresOn: '2027-12-31' },
  'PATCH /api/inbox/macros/:id': { title: 'Título sintético' },
  'PATCH /api/inbox/conversations/:id': { expectedVersion: 1, status: 'pending' },
  'PATCH /api/service-orders/checklist-templates/:id': { name: 'Modelo sintético' },
};

/** Parâmetros de busca que a rota exige. */
export const FIRST_QUERY: Readonly<Record<string, string>> = {
  'GET /api/fiscal/v2/received/:id/manifestation/preview': '?kind=ciencia',
  'GET /api/reports/definitions/:id/export': '?format=csv',
  'GET /api/fiscal/profile/:establishmentId/release': '?on=2027-02-15',
  'GET /api/appointments/professionals/:memberId/time-off': '?from=2027-02-01&to=2027-02-28',
};

/** Alteração sem campo nenhum: tenta estes, um de cada vez, até a validação aceitar. */
export const PATCH_FIELDS: ReadonlyArray<readonly [string, unknown]> = [['name', 'Nome sintético'], ['title', 'Título sintético'], ['notes', 'Nota sintética'], ['description', 'Descrição sintética'], ['active', true]];

/** O começo do caminho até o primeiro parâmetro, inclusive. */
export const recordPrefix = (path: string): string => /^.*?:[A-Za-z]+/u.exec(path)?.[0] ?? path;
