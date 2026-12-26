/**
 * F7-K1: as consultas do catálogo. Cada linha é uma decisão escrita (rota, chave, título e palavras); os campos vêm do contrato (OpenAPI).
 *
 * Consulta nova no sistema NÃO entra sozinha: sem linha aqui, o teste de cobertura derruba com o nome da rota.
 * POST só entra com a marca P: a rota só calcula uma prévia ou gera um link, e não cria pedido, arquivo nem registro de negócio.
 * Pedir arquivo e pedir análise gravam, então são ação (SEG-K3-5).
 */
import { z } from 'zod';

import { isRecord, jsonContentSchema, operationOf, requestBodySchema } from './json-schema.js';

import type { FieldGap, FunctionArea, FunctionCard, FunctionInput, OpenApiSource, RouteKey } from './types.js';

/**
 * Rota, chave, título, como o dono fala e marcas:
 *   S = dado sensível (chaves, conexões, pessoas, trilha, banco, comissão, dados pessoais)
 *   x = a resposta pode trazer texto escrito por gente de fora
 *   L = dado do sistema anterior, só para consulta
 *   P = POST que não grava registro de negócio
 */
type ReadRow = readonly [route: RouteKey, key: string, title: string, words: string, marks: string];

const READS: Readonly<Partial<Record<FunctionArea, readonly ReadRow[]>>> = {
  agenda: [
    ['GET /api/calendar', 'agenda.antiga_lista', 'Compromissos do sistema anterior', '', 'Lx'],
    ['GET /api/calendar/:id', 'agenda.antiga_ver', 'Ver um compromisso do sistema anterior', '', 'Lx'],
    ['GET /api/integrations/google/calendar/events', 'agenda.google_eventos', 'Eventos da agenda do Google', 'google agenda, reunião', 'Sx'],
    ['GET /api/appointments', 'agenda.lista', 'Lista de agendamentos', 'agenda, compromissos, horários marcados, quem vem hoje', 'x'],
    ['GET /api/appointments/availability', 'agenda.horarios_livres', 'Horários livres da agenda', 'horário vago, disponibilidade, encaixe', ''],
    ['GET /api/appointments/professionals', 'agenda.profissionais', 'Profissionais da agenda', 'equipe, quem atende', ''],
    ['GET /api/appointments/:id', 'agenda.ver', 'Ver um agendamento', 'compromisso', 'x'],
    ['GET /api/appointments/professionals/:memberId/working-hours', 'agenda.expediente', 'Expediente do profissional', 'horário de trabalho', ''],
    ['GET /api/appointments/professionals/:memberId/time-off', 'agenda.folgas', 'Folgas do profissional', 'férias, ausência', ''],
  ],
  integracoes: [
    ['GET /api/developer/api-keys', 'integracoes.chaves', 'Chaves de API da empresa', 'chave, token', 'S'],
    ['GET /api/developer/webhooks', 'integracoes.webhooks', 'Webhooks da empresa', 'aviso para outro sistema', 'S'],
    ['GET /api/developer/logs', 'integracoes.registros_api', 'Registro de uso da API', 'chamadas, log', 'Sx'],
    ['GET /api/integration-connections', 'integracoes.conexoes', 'Conexões com outros serviços', 'integração ligada', 'S'],
    ['GET /api/integration-oauth', 'integracoes.contas_ligadas', 'Contas de outros serviços ligadas por autorização', 'conta google ligada', 'S'],
    ['GET /api/observability/integrations', 'integracoes.funcionamento', 'Funcionamento das integrações', 'integração fora do ar', 'Sx'],
    ['GET /api/integrations/providers', 'integracoes.provedores', 'Situação de cada provedor externo', 'integração funcionando, saúde das integrações', 'Sx'],
    ['GET /api/oauth/grants', 'integracoes.aplicativos_meus', 'Aplicativos conectados à minha conta', 'claude, chatgpt, conexão de ia', 'Sx'],
    ['GET /api/oauth/clients', 'integracoes.aplicativos_empresa', 'Aplicativos cadastrados na empresa', '', 'S'],
    ['GET /api/developer/webhooks/deliveries', 'integracoes.webhooks_entregas', 'Entregas dos webhooks', 'aviso não chegou', 'Sx'],
    ['GET /api/developer/webhooks/alerts', 'integracoes.webhooks_alertas', 'Alertas dos webhooks', 'webhook parado', 'Sx'],
    ['GET /api/developer/test-company', 'integracoes.empresa_teste', 'Empresa de teste da API', 'sandbox', 'S'],
  ],
  atendimento: [
    // As chaves dizem "canal", mas a rota devolve conversas. Chave não muda depois de publicada; o título e a marca, sim (FIX-SEG-3, M2).
    ['GET /api/whatsapp', 'atendimento.canais', 'Conversas do WhatsApp com as mensagens', 'whatsapp, zap, o que o cliente mandou', 'x'],
    ['GET /api/whatsapp/:id', 'atendimento.canal_ver', 'Ver uma conversa do WhatsApp', 'mensagens do cliente', 'x'],
    ['GET /api/inbox/queues', 'atendimento.filas', 'Filas de atendimento', 'setor', ''],
    ['GET /api/inbox/channels/health', 'atendimento.canais_saude', 'Funcionamento dos canais de atendimento', 'whatsapp caiu, zap fora do ar', ''],
    ['GET /api/inbox/teams', 'atendimento.equipes', 'Equipes de atendimento', '', ''],
    ['GET /api/inbox/members', 'atendimento.membros', 'Pessoas das filas de atendimento', '', ''],
    ['GET /api/inbox/queues/:id/business-hours', 'atendimento.fila_horario', 'Horário de atendimento da fila', 'expediente', ''],
    ['GET /api/inbox/queues/:id/holidays', 'atendimento.fila_feriados', 'Feriados da fila de atendimento', '', ''],
    ['GET /api/inbox/labels', 'atendimento.etiquetas', 'Etiquetas das conversas', 'marcador', ''],
    ['GET /api/inbox/macros', 'atendimento.respostas_prontas', 'Respostas prontas do atendimento', 'macro, mensagem pronta', ''],
    ['GET /api/inbox/audit', 'atendimento.historico_acoes', 'Histórico de ações do atendimento', 'quem respondeu', 'Sx'],
    ['GET /api/inbox/conversations', 'atendimento.conversas_todas', 'Conversas do atendimento com as mensagens', 'mensagens, o que o cliente disse', 'x'],
    ['GET /api/inbox/quality', 'atendimento.qualidade', 'Qualidade do atendimento', 'satisfação, tempo de resposta', 'x'],
    ['GET /api/whatsapp/channel-preference', 'atendimento.canal_preferido', 'Canal de WhatsApp preferido', '', ''],
    ['GET /api/whatsapp/status', 'atendimento.whatsapp_situacao', 'Situação do WhatsApp', 'whatsapp conectado', ''],
    ['GET /api/whatsapp/evolution/connection-state', 'atendimento.whatsapp_conexao', 'Estado da conexão do WhatsApp por código', 'qr code, conectado', ''],
    ['GET /api/messaging/contacts/:id/consents', 'atendimento.contato_autorizacao', 'Autorização de mensagens do contato', 'consentimento, pode mandar mensagem', 'x'],
    ['GET /api/messaging/parties/:id/consents', 'atendimento.cliente_autorizacao', 'Autorização de mensagens do cliente', 'consentimento, pode mandar mensagem', 'x'],
    ['GET /api/messaging/templates', 'atendimento.modelos', 'Modelos de mensagem da empresa', 'template', ''],
    ['GET /api/inbox/v2/conversations', 'atendimento.conversas', 'Lista de conversas por página', 'mensagens, atendimento, quem está esperando resposta', 'x'],
    ['GET /api/inbox/v2/conversations/:id/panel', 'atendimento.painel_cliente', 'Painel do cliente na conversa', 'quem é o cliente', 'x'],
    ['POST /api/inbox/v2/conversations/:id/actions/invoice-preview', 'atendimento.previa_nota', 'Prévia da nota da venda pela conversa', '', 'Px'],
    ['GET /api/inbox/v2/conversations/:id/assignees', 'atendimento.conversa_responsaveis', 'Quem pode receber a conversa', 'transferir conversa', ''],
    ['GET /api/inbox/v2/attendants', 'atendimento.atendentes', 'Pessoas que podem atender', 'atendente', ''],
    ['GET /api/inbox/queues/:id/response-time', 'atendimento.fila_tempo_resposta', 'Tempo de primeira resposta da fila', '', ''],
  ],
  documentos: [
    ['GET /api/documents', 'documentos.registros', 'Registros de documentos', 'contrato, arquivo', 'x'],
    ['GET /api/documents/:id', 'documentos.registro_ver', 'Ver um registro de documento', '', 'x'],
    ['POST /api/documents/:documentId/download-url', 'documentos.baixar', 'Link para baixar um documento', 'abrir arquivo, baixar pdf', 'Px'],
    ['GET /api/storage/documents', 'documentos.arquivos', 'Arquivos guardados', 'documento, pdf', 'x'],
  ],
  cadastros: [
    ['GET /api/lookups/cep/:cep', 'cadastros.cep', 'Endereço pelo CEP', 'cep, rua, bairro', 'x'],
    ['GET /api/lookups/cnpj/:cnpj', 'cadastros.cnpj', 'Dados da empresa pelo CNPJ', 'cnpj, receita, razão social', 'x'],
    ['GET /api/lookups/holidays/:year', 'cadastros.feriados', 'Feriados nacionais do ano', 'feriado', ''],
    ['GET /api/public-lookups/barcodes/:code', 'cadastros.codigo_barras', 'Produto pelo código de barras', 'ean, gtin', 'x'],
    ['GET /api/parties', 'cadastros.pessoas', 'Lista de clientes, fornecedores e transportadoras', 'cliente, clientes, fornecedor, telefone do cliente', 'x'],
    ['GET /api/parties/:id', 'cadastros.pessoa_ver', 'Ver um cliente, fornecedor ou transportadora', 'ficha do cliente, endereço do cliente', 'x'],
    ['GET /api/parties/by-document/:document', 'cadastros.pessoa_por_documento', 'Procurar cadastro pelo CPF ou CNPJ', 'cpf, cnpj do cliente', 'x'],
    ['GET /api/catalog/items', 'cadastros.produtos', 'Lista de produtos, serviços e kits', 'produto, serviço, preço, quanto custa', ''],
    ['GET /api/catalog/items/:id', 'cadastros.produto_ver', 'Ver um produto, serviço ou kit', 'preço do produto', ''],
    ['GET /api/catalog/categories', 'cadastros.categorias_produto', 'Categorias de produtos', '', ''],
    ['POST /api/catalog/price-adjustments/preview', 'cadastros.previa_reajuste', 'Prévia do reajuste de preços', 'aumentar preço, reajustar', 'P'],
    ['GET /api/parties/:id/credit-checks', 'cadastros.consultas_credito', 'Consultas de crédito da pessoa', 'serasa, score, nome sujo', 'Sx'],
    ['GET /api/parties/:id/summary', 'cadastros.resumo_cliente', 'Resumo do cliente: vendas, em aberto e vencido', 'quanto o cliente deve, quanto comprou, fiado', 'x'],
    ['GET /api/parties/:id/personal-data', 'cadastros.dados_pessoais', 'Dados pessoais do titular para entrega (LGPD)', 'lgpd, meus dados', 'Sx'],
    ['GET /api/parties/:id/receivables', 'cadastros.cliente_a_receber', 'Contas a receber de um cliente', 'quanto o cliente me deve, fiado do cliente, caderneta', 'x'],
  ],
  importacao: [
    ['GET /api/imports/:id', 'importacao.ver', 'Situação de uma importação', 'planilha importada', 'x'],
    ['GET /api/imports/:id/rows', 'importacao.linhas', 'Linhas da importação com os erros', 'erro na planilha', 'x'],
    ['GET /api/imports/:id/errors.csv', 'importacao.erros_csv', 'Planilha com as linhas que têm problema', 'corrigir planilha', 'x'],
    ['GET /api/imports/templates/:file', 'importacao.modelo', 'Modelo de planilha para importar', 'planilha modelo', ''],
  ],
  compras: [
    ['GET /api/purchases', 'compras.antigas', 'Compras do sistema anterior', '', 'Lx'],
    ['GET /api/purchases/:id', 'compras.antiga_ver', 'Ver uma compra do sistema anterior', '', 'Lx'],
    ['GET /api/purchases/orders', 'compras.pedidos', 'Pedidos de compra', 'compra, pedido ao fornecedor', 'x'],
    ['GET /api/purchases/orders/:id', 'compras.pedido_ver', 'Ver um pedido de compra', '', 'x'],
    ['GET /api/purchases/orders/:id/preview', 'compras.pedido_previa', 'Prévia da aprovação do pedido de compra', '', 'x'],
    ['GET /api/purchases/orders/:id/timeline', 'compras.pedido_historico', 'Linha do tempo do pedido de compra', '', 'x'],
    ['GET /api/purchases/approval-rule', 'compras.alcada', 'Regra de aprovação das compras', 'alçada, limite de compra', ''],
    ['GET /api/purchases/locations', 'compras.depositos', 'Depósitos para o pedido de compra', '', ''],
    ['GET /api/purchases/quotations', 'compras.cotacoes', 'Cotações de compra', 'cotação, orçamento de fornecedor', 'x'],
    ['GET /api/purchases/quotations/:id', 'compras.cotacao_ver', 'Ver uma cotação', '', 'x'],
    ['GET /api/purchases/quotations/:id/comparison', 'compras.cotacao_comparar', 'Comparar as propostas da cotação', 'melhor preço, fornecedor mais barato', 'x'],
    ['GET /api/purchases/receipts', 'compras.recebimentos', 'Recebimentos de compra', 'mercadoria que chegou', 'x'],
    ['GET /api/purchases/receipts/:id', 'compras.recebimento_ver', 'Ver um recebimento de compra', '', 'x'],
    ['GET /api/purchases/receipts/:id/preview', 'compras.recebimento_previa', 'Prévia da entrada no estoque', '', 'x'],
    ['POST /api/purchases/xml-entries/preview', 'compras.entrada_xml_previa', 'Prévia da entrada pelo XML da nota', 'xml do fornecedor', 'Px'],
    ['GET /api/purchases/xml-entries/:receivedDocumentId', 'compras.entrada_xml_ver', 'Situação da entrada pelo XML da nota', '', 'x'],
    ['GET /api/purchases/products/purchase-costs', 'compras.custos', 'Custo de compra dos produtos', 'quanto paguei', ''],
    ['GET /api/purchases/costs/alerts', 'compras.custos_alertas', 'Alertas de aumento do custo de compra', 'ficou mais caro', ''],
    ['GET /api/purchases/returns', 'compras.devolucoes', 'Devoluções de compra', 'devolver ao fornecedor', 'x'],
    ['GET /api/purchases/returns/:id', 'compras.devolucao_ver', 'Ver uma devolução de compra', '', 'x'],
    ['POST /api/purchases/returns/preview', 'compras.devolucao_previa', 'Prévia da devolução de compra', '', 'Px'],
  ],
  crm: [
    ['GET /api/crm/pipelines', 'crm.funis', 'Funis de venda com as etapas', 'funil', ''],
    ['GET /api/crm/opportunities', 'crm.oportunidades', 'Oportunidades de venda', 'negócio, funil, kanban, lead', 'x'],
    ['GET /api/crm/opportunities/:id', 'crm.oportunidade_ver', 'Ver uma oportunidade de venda', 'negociação', 'x'],
  ],
  empresa: [
    ['GET /api/companies', 'empresa.lista', 'Minhas empresas', 'filial', ''],
    ['GET /api/companies/:id', 'empresa.ver', 'Dados da empresa', 'cnpj da empresa, endereço da empresa', ''],
    ['GET /api/companies/:id/settings', 'empresa.configuracoes', 'Configurações da empresa', '', ''],
    ['GET /api/users', 'empresa.pessoas', 'Pessoas da empresa', 'usuários, funcionários, equipe', 'S'],
    ['GET /api/users/:id', 'empresa.pessoa_ver', 'Ver uma pessoa da empresa', 'usuário', 'S'],
    ['GET /api/assets/:id/download-url', 'empresa.arquivo_baixar', 'Link para baixar um arquivo da empresa', 'logo', 'x'],
    ['GET /api/access/profiles', 'empresa.perfis_acesso', 'Perfis de acesso', 'permissão, quem pode', 'S'],
    ['GET /api/audit', 'empresa.auditoria', 'Histórico do que cada pessoa fez', 'auditoria, quem mudou, quem apagou', 'Sx'],
    ['GET /api/audit/export.csv', 'empresa.auditoria_csv', 'Baixar o histórico de auditoria em planilha', 'auditoria csv', 'Sx'],
    ['GET /api/audit/records/:resource/:recordId', 'empresa.auditoria_registro', 'Histórico de um registro', 'quem mudou este registro', 'Sx'],
    ['GET /api/license/status', 'empresa.plano_situacao', 'Situação do plano', 'meu plano, assinatura', ''],
    ['GET /api/license/features', 'empresa.plano_recursos', 'Recursos do plano', 'o que meu plano tem', ''],
    ['GET /api/license/limits', 'empresa.plano_limites', 'Limites do plano', 'quantas notas posso emitir, limite do plano', ''],
    ['POST /api/license/check-feature', 'empresa.plano_conferir', 'Conferir se o plano tem um recurso', '', 'P'],
    ['GET /api/branding', 'empresa.marca', 'Marca da empresa', 'logo, cores', ''],
    ['GET /api/business-units', 'empresa.unidades', 'Unidades da empresa', 'filial, loja', ''],
    ['GET /api/business-units/:unitId', 'empresa.unidade_ver', 'Ver uma unidade da empresa', 'filial', ''],
    ['GET /api/onboarding/missions', 'empresa.primeiros_passos', 'Primeiros passos no DZ23', 'por onde começo', ''],
    ['GET /api/demo-data', 'empresa.demonstracao', 'Situação dos dados de demonstração', 'dados de exemplo', ''],
    ['GET /api/privacy/subject-requests', 'empresa.pedidos_titulares', 'Pedidos de titulares de dados (LGPD)', 'lgpd, privacidade', 'Sx'],
  ],
  estoque: [
    ['GET /api/inventory', 'estoque.antigo_registros', 'Registros de estoque do sistema anterior', '', 'L'],
    ['GET /api/inventory/:id', 'estoque.antigo_ver', 'Ver um registro de estoque do sistema anterior', '', 'L'],
    ['GET /api/inventory/movements', 'estoque.antigo_movimentos', 'Movimentos de estoque do sistema anterior', '', 'L'],
    ['GET /api/inventory/v2/locations', 'estoque.depositos', 'Depósitos da empresa', 'almoxarifado, onde fica', ''],
    ['GET /api/inventory/v2/settings', 'estoque.configuracoes', 'Configurações do estoque', '', ''],
    ['GET /api/inventory/v2/balances', 'estoque.saldos', 'Saldo do estoque por depósito e lote', 'quanto tem em estoque, saldo, tem no estoque, quantidade', ''],
    ['GET /api/inventory/v2/movements', 'estoque.movimentos', 'Extrato do estoque', 'kardex, entrada e saída', ''],
    ['GET /api/inventory/v2/movements/:id/reverse-preview', 'estoque.estorno_previa', 'Prévia do estorno de um movimento de estoque', '', ''],
    ['GET /api/inventory/v2/lots', 'estoque.lotes', 'Lotes com saldo e validade', 'validade, vencimento do lote', ''],
    ['GET /api/inventory/v2/lots/expiry-alerts', 'estoque.validade_alertas', 'Produtos perto de vencer', 'validade, vai vencer', ''],
    ['GET /api/inventory/v2/reservations', 'estoque.reservas', 'Reservas do estoque', 'separado, reservado', ''],
    ['GET /api/inventory/v2/blocks', 'estoque.bloqueios', 'Bloqueios do estoque', '', ''],
    ['GET /api/inventory/v2/transfers', 'estoque.transferencias', 'Transferências entre depósitos', '', ''],
    ['GET /api/inventory/v2/transfers/:id', 'estoque.transferencia_ver', 'Ver uma transferência entre depósitos', '', ''],
    ['GET /api/inventory/v2/transfers/:id/preview', 'estoque.transferencia_previa', 'Prévia da transferência entre depósitos', '', ''],
    ['GET /api/inventory/v2/counts', 'estoque.contagens', 'Contagens do estoque', 'inventário, balanço', ''],
    ['GET /api/inventory/v2/counts/:id', 'estoque.contagem_ver', 'Ver uma contagem do estoque', 'inventário', ''],
    ['GET /api/inventory/v2/counts/:id/review', 'estoque.contagem_previa', 'Prévia do ajuste da contagem', 'inventário, diferença', ''],
    ['GET /api/inventory/v2/boms', 'estoque.fichas_tecnicas', 'Fichas técnicas de produção', 'receita, composição', ''],
    ['GET /api/inventory/v2/boms/:id', 'estoque.ficha_tecnica_ver', 'Ver uma ficha técnica', 'receita, composição', ''],
    ['GET /api/inventory/v2/production-orders', 'estoque.producoes', 'Ordens de produção', 'fabricação', ''],
    ['GET /api/inventory/v2/production-orders/:id', 'estoque.producao_ver', 'Ver uma ordem de produção', '', ''],
    ['GET /api/inventory/v2/production-orders/:id/preview', 'estoque.producao_previa', 'Prévia da produção', '', ''],
    ['GET /api/inventory/v2/production-orders/:id/reverse-preview', 'estoque.producao_estorno_previa', 'Prévia do estorno da produção', '', ''],
    ['GET /api/inventory/v2/analytics/abc', 'estoque.curva_abc', 'Curva ABC do estoque', 'o que mais sai', ''],
    ['GET /api/inventory/v2/analytics/turnover', 'estoque.giro', 'Giro e cobertura do estoque', 'produto parado, encalhado', ''],
    ['GET /api/inventory/v2/analytics/replenishment', 'estoque.reposicao', 'O que precisa comprar', 'falta no estoque, estoque baixo, estoque mínimo, repor', ''],
  ],
  financeiro: [
    ['GET /api/financial-documents', 'financeiro.recibos', 'Recibos, promissórias e outros documentos financeiros', 'recibo, promissória, confissão de dívida', 'x'],
    ['GET /api/financial-documents/:id', 'financeiro.recibo_ver', 'Ver um recibo, promissória ou documento financeiro', 'recibo', 'x'],
    ['GET /api/finance/categories', 'financeiro.categorias', 'Categorias financeiras', 'plano de contas', ''],
    ['GET /api/finance/categories/:id', 'financeiro.categoria_ver', 'Ver uma categoria financeira', '', ''],
    ['GET /api/finance/cost-centers', 'financeiro.centros_custo', 'Centros de custo', '', ''],
    ['GET /api/finance/cost-centers/:id', 'financeiro.centro_custo_ver', 'Ver um centro de custo', '', ''],
    ['GET /api/finance/bank-accounts', 'financeiro.contas_bancarias', 'Contas bancárias e caixas', 'banco, conta corrente', 'S'],
    ['GET /api/finance/bank-accounts/:id', 'financeiro.conta_bancaria_ver', 'Ver uma conta bancária', 'agência e conta', 'S'],
    ['GET /api/finance/settings', 'financeiro.configuracoes', 'Configurações do financeiro', 'juros, multa', ''],
    ['GET /api/finance/bank-accounts/:id/statements', 'financeiro.extratos_importados', 'Extratos importados da conta', 'ofx, extrato', 'Sx'],
    ['GET /api/finance/bank-transactions', 'financeiro.lancamentos_extrato', 'Lançamentos do extrato do banco', 'extrato, caiu na conta', 'x'],
    ['GET /api/finance/bank-accounts/:id/statements/pdf', 'financeiro.extratos_pdf', 'Extratos em PDF da conta', 'extrato pdf', 'Sx'],
    ['GET /api/finance/bank-accounts/:id/statements/pdf/:batchId', 'financeiro.extrato_pdf_ver', 'Ver um extrato em PDF para conferir', 'extrato pdf', 'Sx'],
    ['GET /api/finance/bank-connections', 'financeiro.conexoes_banco', 'Conexões com bancos (Open Finance)', 'open finance, banco ligado', ''],
    ['GET /api/finance/charges', 'financeiro.cobrancas', 'Lista de cobranças', 'boleto, pix, link de pagamento, cobrança', 'x'],
    ['GET /api/finance/charges/:id', 'financeiro.cobranca_ver', 'Ver uma cobrança', 'segunda via, boleto, pix', 'x'],
    ['GET /api/finance/charges/availability', 'financeiro.cobranca_tipos', 'Tipos de cobrança que dá para gerar', 'posso gerar boleto', ''],
    ['GET /api/finance/titles', 'financeiro.titulos', 'Contas a receber e a pagar', 'quanto tenho para receber, contas a receber, contas a pagar, quanto tenho para pagar, quem me deve, quanto devo, contas vencidas, fiado, vencido, atrasado, inadimplente, boletos a pagar', 'x'],
    ['GET /api/finance/documents/:id', 'financeiro.titulo_ver', 'Ver uma conta a receber ou a pagar', 'parcelas, baixas, título', 'x'],
    ['GET /api/finance/installments/:id/amount-due', 'financeiro.valor_atualizado', 'Valor atualizado da parcela com juros e multa', 'quanto pagar hoje, juros', ''],
    ['GET /api/finance/transfers', 'financeiro.transferencias', 'Transferências entre contas da empresa', '', ''],
    ['GET /api/finance/documents/:id/attachments/:attachmentId', 'financeiro.anexo_baixar', 'Baixar o anexo de uma conta', 'comprovante', 'x'],
    ['GET /api/finance/suggestions/category', 'financeiro.sugestao_categoria', 'Categoria sugerida para o lançamento', '', ''],
    ['GET /api/finance/parties/:id/titles', 'financeiro.titulos_pessoa', 'Contas de um cliente ou fornecedor', 'fiado, o que o cliente deve, quanto devo ao fornecedor', 'x'],
    ['GET /api/finance/balances', 'financeiro.saldos', 'Saldo das contas', 'quanto tenho no banco, dinheiro em caixa, saldo', ''],
    ['GET /api/finance/cash-flow', 'financeiro.fluxo_caixa', 'Fluxo de caixa previsto e realizado', 'vai faltar dinheiro, entradas e saídas', ''],
    ['GET /api/finance/bank-accounts/:id/ledger', 'financeiro.extrato_conta', 'Extrato da conta com saldo corrido', 'extrato, movimento da conta', 'Sx'],
    ['GET /api/finance/dre', 'financeiro.dre', 'DRE: resultado da empresa', 'lucro, lucro do mês, prejuízo, quanto lucrei', ''],
    ['GET /api/finance/dre-layouts', 'financeiro.dre_modelos', 'Modelos de DRE', '', ''],
    ['GET /api/finance/dre-layouts/:id', 'financeiro.dre_modelo_ver', 'Ver um modelo de DRE', '', ''],
    ['GET /api/finance/recurrences', 'financeiro.recorrencias', 'Contas que se repetem', 'aluguel, conta fixa, despesa fixa', ''],
    ['GET /api/finance/recurrences/:id', 'financeiro.recorrencia_ver', 'Ver uma conta que se repete', 'conta fixa', ''],
    ['GET /api/finance/unapplied-payments', 'financeiro.pagamentos_sem_titulo', 'Pagamentos que chegaram sem conta a receber', 'pix sem dono, dinheiro que caiu', 'x'],
    ['GET /api/sales/contracts/:id/pix-mandate', 'financeiro.pix_automatico', 'Pix Automático do contrato', 'pix recorrente', 'x'],
    ['GET /api/finance/payment-batches', 'financeiro.lotes_pagamento', 'Lotes de pagamento', 'pagar contas, pagamentos a aprovar', 'x'],
    ['GET /api/finance/payment-batches/:id', 'financeiro.lote_pagamento_ver', 'Ver um lote de pagamento', '', 'x'],
    ['GET /api/finance/approval-policies', 'financeiro.alcadas', 'Regras de aprovação de pagamentos', 'alçada', ''],
    ['GET /api/finance/payment-batches/approval-policies', 'financeiro.alcadas_lote', 'Regras de aprovação para quem monta lote', 'alçada', ''],
    ['GET /api/finance/reconciliation', 'financeiro.conciliacao', 'Lançamentos do banco para conciliar', 'conciliar, bater extrato', 'x'],
    ['GET /api/finance/reconciliation/summary', 'financeiro.conciliacao_resumo', 'Resumo da conciliação da conta', 'banco bate com o sistema', ''],
    ['GET /api/finance/reconciliation-rules', 'financeiro.conciliacao_regras', 'Regras de conciliação', '', 'x'],
    ['GET /api/finance/dda', 'financeiro.dda', 'Boletos emitidos contra a empresa', 'dda, boleto para pagar', 'x'],
    ['GET /api/finance/dunning-policy', 'financeiro.regua', 'Régua de cobrança da empresa', 'lembrete de cobrança', ''],
    ['GET /api/finance/installments/:id/dunning', 'financeiro.regua_parcela', 'Lembretes de cobrança de uma parcela', 'cliente foi avisado', ''],
    ['GET /api/finance/dunning/messages', 'financeiro.regua_mensagens', 'Mensagens da régua de cobrança', 'lembretes enviados', ''],
    ['GET /api/card-reconciliation/files', 'financeiro.cartoes_arquivos', 'Arquivos da operadora de cartão', 'maquininha', ''],
    ['GET /api/card-reconciliation/files/:id', 'financeiro.cartoes_arquivo_ver', 'Ver um arquivo da operadora de cartão', 'maquininha', 'x'],
    ['GET /api/card-reconciliation/matches', 'financeiro.cartoes_conferidos', 'Vendas no cartão conferidas com a operadora', 'conciliação de cartão', ''],
    ['GET /api/card-reconciliation/matches/:id', 'financeiro.cartoes_conferido_ver', 'Ver uma venda no cartão conferida', '', ''],
    ['POST /api/card-reconciliation/confirm-preview', 'financeiro.cartoes_previa', 'Prévia da baixa das vendas no cartão', '', 'P'],
    ['GET /api/card-reconciliation/pending', 'financeiro.cartoes_pendencias', 'Pendências das vendas no cartão', 'cartão não caiu, taxa da maquininha', ''],
    ['GET /api/finance/dunning/whatsapp-consent', 'financeiro.cobranca_autorizacao', 'Autorização dos clientes na cobrança por WhatsApp', '', ''],
    ['GET /api/finance/dunning/whatsapp-consent/alerts', 'financeiro.cobranca_autorizacao_aviso', 'Aviso do prazo da autorização na cobrança por WhatsApp', '', ''],
    ['GET /api/finance/dunning/manual-collection', 'financeiro.cobrar_a_mao', 'Clientes para cobrar à mão', 'quem cobrar, ligar cobrando', 'x'],
  ],
  fiscal: [
    ['GET /api/fiscal/readiness', 'notas.antiga_situacao', 'Situação do emissor de notas anterior', '', 'L'],
    ['GET /api/fiscal/documents', 'notas.antigas', 'Notas do sistema anterior', '', 'Lx'],
    ['GET /api/fiscal/documents/:id', 'notas.antiga_ver', 'Ver uma nota do sistema anterior', '', 'Lx'],
    ['GET /api/fiscal/documents/:id/artifacts/:kind', 'notas.antiga_arquivo', 'Baixar o arquivo de uma nota do sistema anterior', 'xml, danfe antiga', 'Lx'],
    ['GET /api/lookups/fiscal-codes', 'notas.codigos', 'Procurar código fiscal', 'ncm, cest, cfop, cst, ibge', ''],
    ['GET /api/lookups/fiscal-codes/:type/:code', 'notas.codigo_ver', 'Conferir um código fiscal', 'ncm, cfop', ''],
    ['GET /api/establishments', 'notas.estabelecimentos', 'Estabelecimentos da empresa', 'matriz, filial, inscrição estadual', ''],
    ['GET /api/establishments/:id', 'notas.estabelecimento_ver', 'Ver um estabelecimento', 'matriz, filial', ''],
    ['GET /api/fiscal/profile/:establishmentId/regime', 'notas.regime', 'Regime tributário do estabelecimento', 'simples nacional, mei, lucro presumido', ''],
    ['POST /api/fiscal/profile/:establishmentId/activation/preview', 'notas.ativacao_previa', 'Prévia de ligar a emissão valendo', 'produção, homologação', 'P'],
    ['GET /api/fiscal/operation-rules', 'notas.regras_operacao', 'Regras fiscais por operação', 'cfop da venda', ''],
    ['GET /api/fiscal/v2/certificates/:establishmentId', 'notas.certificado', 'Situação do certificado digital', 'certificado a1, certificado vencendo', ''],
    ['GET /api/fiscal/v2/documents', 'notas.lista', 'Lista de notas fiscais', 'nota, notas emitidas, nfe, nfce, nfse, cupom', 'x'],
    ['GET /api/fiscal/v2/documents/:id', 'notas.ver', 'Ver uma nota fiscal', 'situação da nota, nota rejeitada', 'x'],
    ['GET /api/fiscal/v2/documents/:id/calculation', 'notas.impostos', 'Impostos de uma nota fiscal', 'icms, ibs, cbs', ''],
    ['GET /api/fiscal/v2/models', 'notas.modelos', 'Tipos de nota que a empresa emite', 'nfe, nfce, nfse', ''],
    ['GET /api/fiscal/v2/documents/:id/files', 'notas.arquivos', 'Arquivos da nota: DANFE em PDF e XML', 'danfe, xml, pdf da nota, imprimir nota', ''],
    ['GET /api/fiscal/v2/files/:fileId/download', 'notas.baixar_arquivo', 'Link para baixar o DANFE ou o XML', 'danfe, xml, segunda via da nota', 'x'],
    ['POST /api/fiscal/preview', 'notas.previa', 'Prévia dos impostos antes de emitir', 'quanto vai dar de imposto', 'P'],
    ['POST /api/fiscal/simulation', 'notas.simulacao', 'Simulação de impostos', 'simular imposto', 'P'],
    ['GET /api/fiscal/v2/transport-services', 'notas.transportes', 'Prestações de transporte', 'frete, cte', 'x'],
    ['GET /api/fiscal/v2/transport-services/:id', 'notas.transporte_ver', 'Ver uma prestação de transporte', 'cte', 'x'],
    ['GET /api/fiscal/v2/dce/declarations', 'notas.declaracoes_conteudo', 'Declarações de conteúdo', 'dce, correios', 'x'],
    ['GET /api/fiscal/v2/dce/declarations/:id', 'notas.declaracao_conteudo_ver', 'Ver uma declaração de conteúdo', 'dce', 'x'],
    ['POST /api/fiscal/v2/dce/declarations/:id/preview', 'notas.declaracao_conteudo_previa', 'Prévia da declaração de conteúdo', 'dce', 'Px'],
    ['GET /api/fiscal/v2/documents/:id/cancellation', 'notas.cancelamento_previa', 'Prévia do cancelamento da nota', 'cancelar nota, dá para cancelar', 'x'],
    ['GET /api/fiscal/v2/received', 'notas.recebidas', 'Notas recebidas de fornecedores', 'nota de compra, nota contra meu cnpj', 'x'],
    ['GET /api/fiscal/v2/received/:id', 'notas.recebida_ver', 'Ver uma nota recebida', '', 'x'],
    ['GET /api/fiscal/v2/received/suppliers', 'notas.recebidas_por_fornecedor', 'IBS e CBS das notas recebidas por fornecedor', 'crédito de imposto', 'x'],
    ['GET /api/fiscal/v2/received/capture-targets', 'notas.captura_estabelecimentos', 'Estabelecimentos que buscam notas recebidas', '', ''],
    ['GET /api/fiscal/v2/received/:id/manifestation/preview', 'notas.manifestacao_previa', 'Prévia da resposta à nota recebida', 'manifestação', 'x'],
    ['GET /api/fiscal/v2/received/:id/manifestations', 'notas.manifestacoes', 'Respostas já dadas à nota recebida', 'manifestação', 'x'],
    ['GET /api/fiscal/v2/received/:id/downloads/:fileId', 'notas.recebida_xml', 'Link para baixar o XML da nota recebida', 'xml do fornecedor', 'x'],
    ['GET /api/fiscal/v2/received/settings/:establishmentId', 'notas.ciencia_automatica', 'Ciência automática das notas recebidas', '', ''],
    ['POST /api/fiscal/v2/transport-services/:id/tax-preview', 'notas.transporte_previa', 'Prévia dos impostos do transporte', 'cte', 'P'],
    ['POST /api/fiscal/v2/documents/:id/correction-letters/preview', 'notas.carta_correcao_previa', 'Prévia da carta de correção', 'corrigir nota', 'Px'],
    ['GET /api/fiscal/v2/manifests', 'notas.manifestos', 'Manifestos de carga', 'mdfe', 'x'],
    ['GET /api/fiscal/v2/manifests/open-alerts', 'notas.manifestos_abertos', 'Manifestos de carga que faltam encerrar', 'mdfe aberto', ''],
    ['GET /api/fiscal/v2/manifests/:id', 'notas.manifesto_ver', 'Ver um manifesto de carga', 'mdfe', 'x'],
    ['POST /api/fiscal/v2/manifests/:id/preview', 'notas.manifesto_previa', 'Prévia do manifesto de carga', 'mdfe', 'Px'],
    ['GET /api/fiscal/v2/documents/:id/mdfe', 'notas.mdfe_situacao', 'Situação do manifesto emitido', 'mdfe encerrado', 'x'],
    ['POST /api/fiscal/v2/documents/:id/mdfe/close/preview', 'notas.mdfe_encerrar_previa', 'Prévia do encerramento do manifesto', 'encerrar mdfe', 'P'],
    ['POST /api/fiscal/v2/documents/:id/mdfe/drivers/preview', 'notas.mdfe_condutor_previa', 'Prévia da inclusão de motorista no manifesto', 'condutor', 'P'],
    ['POST /api/fiscal/v2/documents/:id/mdfe/documents/preview', 'notas.mdfe_nota_previa', 'Prévia da inclusão de nota no manifesto', '', 'P'],
    ['GET /api/fiscal/v2/fleet/vehicles', 'notas.veiculos', 'Veículos da frota', 'caminhão, placa', ''],
    ['GET /api/fiscal/v2/fleet/vehicles/:id', 'notas.veiculo_ver', 'Ver um veículo da frota', 'placa', ''],
    ['GET /api/fiscal/v2/fleet/drivers', 'notas.motoristas', 'Motoristas da frota', 'condutor', ''],
    ['GET /api/fiscal/v2/fleet/drivers/:id', 'notas.motorista_ver', 'Ver um motorista da frota', 'condutor', ''],
    ['GET /api/fiscal/v2/number-voids', 'notas.numeros_inutilizados', 'Números de nota inutilizados', 'inutilização', 'x'],
    ['GET /api/fiscal/v2/number-voids/availability', 'notas.inutilizacao_disponivel', 'Se ainda dá para inutilizar número de nota', 'inutilização', ''],
    ['GET /api/fiscal/v2/number-voids/gaps', 'notas.numeros_pulados', 'Números de nota pulados', 'numeração, lacuna', ''],
    ['POST /api/fiscal/v2/number-voids/preview', 'notas.inutilizacao_previa', 'Prévia da inutilização de números', '', 'P'],
    ['GET /api/fiscal/v2/delivery-settings/:establishmentId', 'notas.envio_automatico', 'Envio automático da nota ao cliente e ao contador', 'contador', ''],
    ['GET /api/fiscal/v2/documents/:id/deliveries', 'notas.envios', 'Envios da nota', 'cliente recebeu a nota', 'x'],
    ['GET /api/fiscal/v2/exports', 'notas.pacotes_mes', 'Pacotes de notas já pedidos', 'xml do mês', ''],
    ['GET /api/fiscal/v2/exports/:id', 'notas.pacote_mes_ver', 'Situação de um pacote de notas', '', ''],
    ['GET /api/fiscal/v2/exports/:id/download', 'notas.pacote_mes_baixar', 'Link para baixar o pacote de notas do mês', 'xml do mês', 'x'],
    ['POST /api/fiscal/v2/documents/download-selection', 'notas.baixar_varias', 'Link para baixar várias notas de uma vez', 'danfe, xml', 'Px'],
    ['POST /api/sales/:saleId/fiscal-documents/preview', 'notas.venda_previa', 'Prévia da nota da venda', '', 'Px'],
    ['GET /api/sales/:saleId/fiscal-documents', 'notas.da_venda', 'Notas de uma venda', 'esta venda tem nota', 'x'],
    ['POST /api/recurring-contracts/:id/cycles/:cycleId/fiscal-documents/preview', 'notas.contrato_previa', 'Prévia da nota do contrato', '', 'Px'],
    ['GET /api/recurring-contracts/:id/cycles/:cycleId/fiscal-documents', 'notas.do_contrato', 'Notas de um mês do contrato', '', 'x'],
    ['POST /api/pos/sales/:id/fiscal-documents/preview', 'notas.caixa_previa', 'Prévia da nota da venda do caixa', 'cupom', 'Px'],
    ['GET /api/pos/sales/:id/fiscal-documents', 'notas.do_caixa', 'Notas de uma venda do caixa', 'cupom', 'x'],
    ['GET /api/fiscal/v2/documents/:id/returns', 'notas.devolucoes', 'Devoluções e complementos de uma nota', 'nota de devolução', 'x'],
    ['POST /api/fiscal/v2/documents/:id/returns/preview', 'notas.devolucao_previa', 'Prévia da nota de devolução', 'devolver', 'Px'],
    ['POST /api/fiscal/v2/documents/:id/complementary/preview', 'notas.complementar_previa', 'Prévia da nota complementar', '', 'Px'],
    ['POST /api/fiscal/v2/received/:id/returns/preview', 'notas.devolucao_compra_previa', 'Prévia da devolução de uma nota recebida', 'devolver ao fornecedor', 'Px'],
    ['GET /api/fiscal/v2/auto-issue/:establishmentId', 'notas.emissao_automatica', 'Emissão automática de notas', 'nota sozinha', ''],
    ['POST /api/fiscal/v2/auto-issue/:establishmentId/preview', 'notas.emissao_automatica_previa', 'Prévia de ligar a emissão automática', '', 'P'],
    ['GET /api/fiscal/v2/auto-issue/pendings', 'notas.emissao_automatica_pendencias', 'Notas que a emissão automática não conseguiu emitir', 'nota não saiu', 'x'],
    ['GET /api/fiscal/v2/tax-rules', 'notas.regras_imposto', 'Regras de imposto da empresa', 'alíquota', ''],
    ['GET /api/fiscal/v2/received/:id/payable-suggestion', 'notas.recebida_conta_sugerida', 'Conta a pagar sugerida pela nota recebida', '', 'x'],
    ['GET /api/fiscal/v2/documents/:id/settlement-links', 'notas.vinculo_financeiro', 'Ligação da nota com o financeiro', 'nota paga', ''],
    ['GET /api/fiscal/v2/received/:id/product-import', 'notas.recebida_produtos_previa', 'Prévia dos produtos da nota recebida', 'cadastrar produtos da nota', 'x'],
    ['GET /api/fiscal/v2/alerts/sales-without-document', 'notas.vendas_sem_nota', 'Vendas sem nota fiscal', 'falta emitir nota, venda sem nota', 'x'],
    ['GET /api/fiscal/v2/received/alerts', 'notas.recebidas_alertas', 'Notas recebidas que pedem resposta', 'manifestação, prazo', 'x'],
    ['GET /api/fiscal/v2/telecom/product-profiles', 'notas.telecom_servicos', 'Serviços de telecomunicação para a nota', 'nfcom', ''],
    ['GET /api/fiscal/v2/telecom/subscribers', 'notas.telecom_assinantes', 'Assinantes de telecomunicação', 'nfcom', 'x'],
    ['POST /api/fiscal/v2/telecom/nfcom/preview', 'notas.telecom_previa', 'Prévia da nota de telecomunicação', 'nfcom', 'Px'],
    ['GET /api/fiscal/v2/gas/units', 'notas.gas_unidades', 'Unidades de consumo de gás', 'nfgas', 'x'],
    ['GET /api/fiscal/v2/gas/units/:id', 'notas.gas_unidade_ver', 'Ver uma unidade de consumo de gás', 'nfgas', 'x'],
    ['GET /api/fiscal/v2/gas/units/:id/readings', 'notas.gas_leituras', 'Leituras do medidor de gás', 'nfgas', ''],
    ['POST /api/fiscal/v2/gas/nfgas/preview', 'notas.gas_previa', 'Prévia da nota de gás', 'nfgas', 'Px'],
    ['GET /api/fiscal/v2/carrier-settings/:establishmentId', 'notas.transportador', 'Registro de transportador do estabelecimento', 'rntrc', ''],
  ],
  lojas: [
    ['GET /api/marketplaces/orders', 'lojas.pedidos', 'Pedidos das lojas virtuais', 'mercado livre, shopee, marketplace', 'x'],
    ['GET /api/marketplaces/orders/:id', 'lojas.pedido_ver', 'Ver um pedido de loja virtual', 'marketplace', 'x'],
    ['GET /api/marketplaces/stores', 'lojas.lista', 'Lojas virtuais ligadas', 'mercado livre, shopee, marketplace', ''],
    ['GET /api/marketplaces/stores/:id/items', 'lojas.anuncios', 'Anúncios ligados aos produtos', 'anúncio', 'x'],
  ],
  ordens_servico: [
    ['GET /api/service-orders', 'os.lista', 'Ordens de serviço', 'os, serviço, conserto', 'x'],
    ['GET /api/service-orders/settings', 'os.configuracoes', 'Regra de aceite das ordens de serviço', '', ''],
    ['GET /api/service-orders/checklist-templates', 'os.modelos_checklist', 'Modelos de checklist', '', ''],
    ['GET /api/service-orders/technicians', 'os.tecnicos', 'Técnicos da empresa', '', ''],
    ['GET /api/service-orders/:id', 'os.ver', 'Ver uma ordem de serviço', 'os', 'x'],
    ['GET /api/service-orders/:id/events', 'os.historico', 'Linha do tempo da ordem de serviço', '', 'x'],
    ['GET /api/service-orders/:id/attachments/:attachmentId/download', 'os.baixar_foto', 'Link para baixar foto ou assinatura da ordem', 'foto do serviço', 'x'],
    ['GET /api/service-orders/:id/acceptance-preview', 'os.aceite_previa', 'Resumo da ordem para o aceite do cliente', '', 'x'],
    ['GET /api/service-orders/:id/parts', 'os.pecas', 'Peças da ordem de serviço', '', ''],
    ['GET /api/service-orders/:id/labor', 'os.mao_de_obra', 'Mão de obra da ordem de serviço', 'horas trabalhadas', ''],
    ['GET /api/service-orders/:id/billing/preview', 'os.faturamento_previa', 'Prévia da cobrança da ordem de serviço', 'faturar os', 'x'],
  ],
  geral: [
    ['GET /api/search', 'geral.busca', 'Procurar em todo o DZ23', 'achar, buscar cliente, buscar venda', 'x'],
    ['GET /api/observability/incidents', 'geral.ocorrencias', 'Ocorrências do sistema na empresa', 'fora do ar, erro no sistema', 'x'],
    ['GET /api/observability/metrics', 'geral.medidas', 'Medidas de uso do sistema na empresa', '', ''],
    ['GET /api/pricing/unit-price', 'geral.preco_unitario', 'Preço de um item para um cliente', 'quanto custa, tabela de preço, preço do cliente', ''],
    ['GET /api/legacy-migration-report', 'geral.migracao_pendente', 'O que não veio do sistema anterior', 'migração', 'x'],
  ],
  caixa: [
    ['GET /api/pos/register/current', 'caixa.antigo_atual', 'Caixa aberto do sistema anterior', '', 'L'],
    ['GET /api/pos/sales', 'caixa.antigas_vendas', 'Vendas do caixa no formato anterior', '', 'Lx'],
    ['GET /api/pos/cash-movements', 'caixa.antigos_movimentos', 'Sangrias e suprimentos do sistema anterior', '', 'L'],
    ['GET /api/pos/integration-outbox/status', 'caixa.fila_integracao', 'Fila de integração do caixa', '', 'Sx'],
    ['GET /api/pos/advanced', 'caixa.extras', 'Vendas em espera, orçamentos e trocas do caixa', 'venda suspensa, troca', 'x'],
    ['GET /api/pos/v2/terminals', 'caixa.terminais', 'Terminais do caixa', 'pdv', ''],
    ['GET /api/pos/v2/settings', 'caixa.configuracoes', 'Configurações do caixa', '', ''],
    ['GET /api/pos/v2/shifts/current', 'caixa.turno_atual', 'Turno aberto do caixa', 'caixa aberto, quanto tem no caixa', ''],
    ['GET /api/pos/v2/shifts/:id', 'caixa.turno_ver', 'Ver um turno do caixa', 'fechamento do caixa', ''],
    ['GET /api/pos/v2/shifts/:id/history', 'caixa.turno_historico', 'Histórico do turno do caixa', 'sangria, suprimento', ''],
    ['GET /api/pos/v2/shifts/:id/closing-preview', 'caixa.fechamento_previa', 'Prévia do fechamento do caixa', 'fechar caixa', ''],
    ['GET /api/pos/v2/tef/connection', 'caixa.maquininha', 'Situação da maquininha', 'tef', ''],
    ['GET /api/pos/v2/tef/transactions', 'caixa.cartoes', 'Cobranças no cartão pelo caixa', 'tef, maquininha', ''],
    ['GET /api/pos/v2/tef/transactions/:id', 'caixa.cartao_ver', 'Ver uma cobrança no cartão', 'tef', ''],
    ['GET /api/pos/v2/tef/shifts/:shiftId/summary', 'caixa.cartoes_turno', 'Resumo do cartão no turno', 'tef', ''],
    ['POST /api/pos/v2/sales/preview', 'caixa.venda_previa', 'Prévia da venda do caixa', 'total da venda', 'P'],
    ['GET /api/pos/v2/sales', 'caixa.vendas', 'Vendas do caixa', 'pdv, vendas de hoje, cupom', 'x'],
    ['GET /api/pos/v2/sales/:id', 'caixa.venda_ver', 'Ver uma venda do caixa', 'pdv', 'x'],
    ['GET /api/pos/v2/sales/:id/receipt', 'caixa.comprovante', 'Comprovante de uma venda do caixa', 'recibo da venda, segunda via, cupom', 'x'],
    ['GET /api/pos/v2/terminals/:id/receipt-header', 'caixa.comprovante_cabecalho', 'Cabeçalho do comprovante do caixa', 'dados da empresa no comprovante', ''],
    ['GET /api/pos/v2/sales/:id/cancel-preview', 'caixa.venda_cancelar_previa', 'Prévia do cancelamento de uma venda do caixa', 'cancelar venda', 'x'],
    ['GET /api/pos/v2/devices', 'caixa.aparelhos', 'Aparelhos do caixa', '', ''],
    ['GET /api/pos/v2/offline-sales', 'caixa.vendas_pendentes', 'Vendas feitas sem internet que têm pendência', 'venda offline', 'x'],
    ['GET /api/pos/v2/offline-sales/:id/resolve-preview', 'caixa.venda_pendente_previa', 'Prévia da solução de uma venda pendente', '', 'x'],
    ['GET /api/pos/v2/overview', 'caixa.visao_geral', 'Visão geral do caixa', 'caixa aberto', ''],
    ['GET /api/pos/v2/reports/sales', 'caixa.relatorio_vendas', 'Relatório de vendas do caixa', 'quanto vendi no caixa', ''],
    ['GET /api/pos/v2/reports/sales.csv', 'caixa.relatorio_vendas_csv', 'Planilha de vendas do caixa', 'csv', 'x'],
  ],
  relatorios: [
    ['GET /api/reports', 'relatorios.registros', 'Registros de relatórios', '', 'L'],
    ['GET /api/reports/:id', 'relatorios.registro_ver', 'Ver um registro de relatório', '', 'L'],
    ['GET /api/health-score-settings', 'relatorios.saude_configuracoes', 'Configurações da saúde do negócio', '', ''],
    ['GET /api/health-score-settings/:id', 'relatorios.saude_configuracao_ver', 'Ver uma configuração da saúde do negócio', '', ''],
    ['GET /api/operational-intelligence/timeline', 'relatorios.acontecimentos', 'Acontecimentos recentes da empresa', 'o que aconteceu', 'x'],
    ['GET /api/operational-intelligence/next-best-actions', 'relatorios.o_que_fazer', 'Próximas ações sugeridas', 'o que fazer hoje, prioridade', 'x'],
    ['GET /api/dashboard/summary', 'relatorios.painel', 'Resumo da empresa', 'como está a empresa, painel, início', ''],
    ['GET /api/dashboard/insight', 'relatorios.painel_analise', 'Análise da Sofia sobre o painel', 'resumo do dia', ''],
    ['GET /api/reports/library', 'relatorios.disponiveis', 'Relatórios disponíveis', 'relatório', ''],
    ['GET /api/reports/library/:key', 'relatorios.ver', 'Ver um relatório', 'relatório de vendas, relatório de estoque', 'x'],
    ['GET /api/reports/metrics', 'relatorios.metricas', 'Medidas usadas nos relatórios', '', ''],
    ['GET /api/reports/metrics/:key', 'relatorios.metrica_ver', 'Entender uma medida dos relatórios', '', ''],
    ['GET /api/reports/indicators/operational-summary', 'relatorios.resumo_operacional', 'Resumo da operação', 'números da empresa', ''],
    ['GET /api/reports/datasets', 'relatorios.bases', 'Bases para montar relatório', '', ''],
    ['POST /api/reports/definitions/preview', 'relatorios.personalizado_previa', 'Prévia de um relatório personalizado', '', 'Px'],
    ['GET /api/reports/definitions', 'relatorios.personalizados', 'Relatórios personalizados', 'meus relatórios', ''],
    ['GET /api/reports/definitions/:id', 'relatorios.personalizado_ver', 'Ver a montagem de um relatório personalizado', '', ''],
    ['GET /api/reports/definitions/:id/run', 'relatorios.personalizado_abrir', 'Abrir um relatório personalizado', 'rodar relatório', 'x'],
    ['POST /api/reports/definitions/:id/share/preview', 'relatorios.personalizado_compartilhar_previa', 'Prévia de compartilhar um relatório personalizado', '', 'P'],
    ['GET /api/reports/views', 'relatorios.visoes', 'Visões salvas de relatórios', '', ''],
    ['GET /api/reports/views/:id/run', 'relatorios.visao_abrir', 'Abrir uma visão salva', '', 'x'],
    ['POST /api/reports/views/:id/share/preview', 'relatorios.visao_compartilhar_previa', 'Prévia de compartilhar uma visão salva', '', 'P'],
    ['GET /api/reports/library/:key/export', 'relatorios.exportar_agora', 'Baixar um relatório na hora', 'excel, planilha, pdf', 'x'],
    ['GET /api/reports/definitions/:id/export', 'relatorios.personalizado_exportar_agora', 'Baixar um relatório personalizado na hora', 'excel, planilha', 'x'],
    ['GET /api/reports/exports', 'relatorios.exportacoes', 'Arquivos de relatório já pedidos', 'exportação', ''],
    ['GET /api/reports/exports/:id', 'relatorios.exportacao_ver', 'Situação de um arquivo de relatório', 'exportação', ''],
    ['GET /api/reports/exports/:id/download', 'relatorios.exportacao_baixar', 'Baixar o arquivo de um relatório', 'exportação', 'x'],
    ['GET /api/reports/schedules', 'relatorios.agendados', 'Envios agendados de relatórios', 'relatório por e-mail', ''],
    ['GET /api/reports/schedules/:id', 'relatorios.agendado_ver', 'Ver um envio agendado de relatório', '', ''],
    ['POST /api/reports/schedules/:id/authorization/preview', 'relatorios.agendado_previa', 'Prévia da autorização de um envio agendado', '', 'P'],
    ['GET /api/reports/schedules/:id/deliveries', 'relatorios.agendado_envios', 'Envios já feitos de um relatório agendado', '', ''],
    ['GET /api/reports/indicators/customer-health', 'relatorios.saude_clientes', 'Saúde dos clientes', 'cliente sumido, cliente que parou de comprar', 'x'],
  ],
  sofia: [
    ['GET /api/automations', 'sofia.automacoes_antigas', 'Registros de automações', '', 'L'],
    ['GET /api/automations/:id', 'sofia.automacao_antiga_ver', 'Ver um registro de automação', '', 'L'],
    ['GET /api/agents', 'sofia.agentes', 'Agentes da Sofia', 'assistente', ''],
    ['GET /api/agents/:id', 'sofia.agente_ver', 'Ver um agente da Sofia', 'assistente', ''],
    ['GET /api/knowledge', 'sofia.conhecimento', 'Base de conhecimento', 'o que a sofia sabe', 'x'],
    ['GET /api/knowledge/:id', 'sofia.conhecimento_ver', 'Ver um texto da base de conhecimento', '', 'x'],
    ['GET /api/modules', 'sofia.modulos', 'Módulos da empresa', 'módulo ligado', ''],
    ['GET /api/modules/:id', 'sofia.modulo_ver', 'Ver um módulo da empresa', '', ''],
    ['GET /api/automation/templates', 'sofia.automacao_modelos', 'Modelos de automação', 'automação pronta', ''],
    ['GET /api/automation/rules', 'sofia.automacoes', 'Automações instaladas', 'automação ligada', ''],
    ['GET /api/automation/runs', 'sofia.automacao_execucoes', 'Execuções das automações', 'automação falhou', 'x'],
    ['GET /api/agent-tools/registry', 'sofia.ferramentas', 'O que a Sofia pode fazer', 'ferramentas da sofia', 'S'],
    ['GET /api/agents/:agentId/tools', 'sofia.agente_ferramentas', 'O que um agente da Sofia pode fazer', '', ''],
    ['GET /api/agent-tool-operations', 'sofia.pedidos', 'Pedidos da Sofia para aprovar', 'aprovação, sofia pediu', 'Sx'],
    ['GET /api/agent-tool-limits', 'sofia.limites', 'Limites da Sofia', 'limite de gasto', 'S'],
    ['GET /api/sofia/extractions/:id', 'sofia.leitura_ver', 'Ver a leitura de um documento enviado', 'documento lido, conferir leitura', 'Sx'],
    ['GET /api/observability/sofia', 'sofia.uso', 'Uso da Sofia', 'quanto usei a sofia', ''],
  ],
  tarefas: [
    ['GET /api/tasks', 'tarefas.lista', 'Lista de tarefas', 'tarefa, pendência, a fazer', 'x'],
    ['GET /api/tasks/:id', 'tarefas.ver', 'Ver uma tarefa', '', 'x'],
    ['GET /api/projects', 'tarefas.projetos', 'Projetos', 'projeto', 'x'],
    ['GET /api/projects/:id', 'tarefas.projeto_ver', 'Ver um projeto', '', 'x'],
  ],
  vendas: [
    ['GET /api/price-lists', 'vendas.tabelas_preco', 'Tabelas de preço', 'preço de atacado', ''],
    ['GET /api/price-lists/:id', 'vendas.tabela_preco_ver', 'Ver uma tabela de preço', '', ''],
    ['GET /api/salespeople', 'vendas.vendedores', 'Vendedores', 'vendedor', ''],
    ['GET /api/salespeople/:id', 'vendas.vendedor_ver', 'Ver um vendedor', '', ''],
    ['GET /api/commission-rules', 'vendas.regras_comissao', 'Regras de comissão', '', 'S'],
    ['GET /api/commission-rules/:id', 'vendas.regra_comissao_ver', 'Ver uma regra de comissão', '', 'S'],
    ['GET /api/sales/rules', 'vendas.regras', 'Regras de venda: desconto máximo, validade e rodapé do orçamento', 'desconto máximo, validade do orçamento', ''],
    ['GET /api/sales/settings', 'vendas.configuracoes', 'Configurações de venda', 'numeração', ''],
    ['GET /api/commissions', 'vendas.comissoes', 'Comissões dos vendedores', 'comissão a pagar', 'Sx'],
    ['GET /api/commissions/summary', 'vendas.comissoes_resumo', 'Resumo das comissões por vendedor', 'quanto devo de comissão', 'S'],
    ['GET /api/sales/documents', 'vendas.lista', 'Orçamentos, pedidos e vendas', 'venda, orçamento, pedido, quanto vendi, últimas vendas', 'x'],
    ['GET /api/sales/documents/:id', 'vendas.ver', 'Ver um orçamento, pedido ou venda', 'venda, orçamento', 'x'],
    ['GET /api/sales/contracts', 'vendas.contratos', 'Contratos recorrentes', 'mensalidade, assinatura, contrato', 'x'],
    ['GET /api/sales/contracts/:id', 'vendas.contrato_ver', 'Ver um contrato recorrente', 'mensalidade', 'x'],
    ['GET /api/sales/contracts/:id/preview', 'vendas.contrato_proximas_cobrancas', 'Próximas cobranças do contrato', 'mensalidade', ''],
    ['GET /api/sales/reports/summary', 'vendas.relatorio', 'Relatório de vendas por período', 'quanto vendi, faturamento, vendas do mês, melhores clientes, mais vendidos, melhor vendedor', 'x'],
    ['GET /api/sales/reports/summary.csv', 'vendas.relatorio_csv', 'Planilha de vendas por período', 'csv, faturamento', 'x'],
    ['GET /api/sales/contracts/:id/adjustments', 'vendas.contrato_reajustes', 'Reajustes do contrato', 'aumento da mensalidade', ''],
  ],
};

export const AREA_NAMES: Readonly<Record<FunctionArea, string>> = {
  agenda: 'Agenda', atendimento: 'Atendimento e mensagens', cadastros: 'Clientes, fornecedores e produtos', caixa: 'Caixa', compras: 'Compras',
  crm: 'Funil de vendas', documentos: 'Documentos', empresa: 'Empresa, conta e acesso', estoque: 'Estoque', financeiro: 'Financeiro',
  fiscal: 'Notas fiscais', geral: 'Geral', importacao: 'Importação de dados', integracoes: 'API, conexões e integrações', lojas: 'Lojas virtuais',
  ordens_servico: 'Ordens de serviço', relatorios: 'Relatórios e indicadores', sofia: 'Sofia e automações', tarefas: 'Tarefas e projetos',
  vendas: 'Vendas, contratos e comissões',
};

export const READ_ROUTES: readonly RouteKey[] = Object.values(READS).flatMap((rows) => rows.map(([route]) => route));

/** 'nota, danfe' → ['nota', 'danfe']. */
export function wordList(words: string): string[] {
  return words.split(',').map((word) => word.trim()).filter(Boolean);
}

export function buildReadCards(openapi: OpenApiSource): FunctionCard[] {
  return Object.entries(READS).flatMap(([area, rows]) => rows.map((row) => readCard(row, area as FunctionArea, openapi)));
}

function readCard([route, key, title, words, marks]: ReadRow, area: FunctionArea, openapi: OpenApiSource): FunctionCard {
  const operation = operationOf(openapi, route);
  const gaps = gapsOf(route, operation);
  const old = marks.includes('L');
  if (route.startsWith('POST ') !== marks.includes('P')) throw new Error(`${route}: consulta por POST só com a marca P, depois de conferir que a rota não grava.`);
  return {
    key, title, keywords: wordList(words), route, groups: ['consultar'], area,
    description: `${title}. Área: ${AREA_NAMES[area]}. Só consulta.${old ? ' Dados do sistema anterior.' : ''}`,
    risk: marks.includes('S') ? 'leitura_sensivel' : 'leitura',
    input: inputOf(route, operation),
    foreignText: marks.includes('x'),
    retry: { kind: 'unica' },
    directory: false,
    since: 1,
    ...(gaps.length > 0 ? { gaps } : {}),
    ...(old ? { legacy: true } : {}),
  };
}

interface Parameter { name: string; in: string; required: boolean; schema: Record<string, unknown> }

function parametersOf(operation: Record<string, unknown> | undefined): Parameter[] {
  const list = Array.isArray(operation?.parameters) ? operation.parameters as unknown[] : [];
  return list.filter(isRecord).map((item) => ({
    name: String(item.name), in: String(item.in), required: item.required === true,
    schema: { ...(isRecord(item.schema) ? item.schema : { type: 'string' }), ...(typeof item.description === 'string' ? { description: item.description } : {}) },
  }));
}

function inputOf(route: string, operation: Record<string, unknown> | undefined): FunctionInput {
  const declared = parametersOf(operation);
  const path = [...route.matchAll(/:(\w+)/gu)].map((match) => match[1] ?? '');
  const params = path.map((name) => declared.find((item) => item.in === 'path' && item.name === name) ?? { name, in: 'path', required: true, schema: { type: 'string', minLength: 1 } });
  const query = declared.filter((item) => item.in === 'query');
  const body = requestBodySchema(operation);
  return {
    ...(params.length > 0 ? { params: objectOf(params.map((item) => ({ ...item, required: true }))) } : {}),
    ...(query.length > 0 ? { query: objectOf(query) } : {}),
    ...(body ? { body: zodFrom(body) } : {}),
  };
}

/** Só os campos declarados: campo que o contrato não descreve é recusado, e a pendência fica à vista em `gaps`. */
function objectOf(fields: readonly Parameter[]): z.ZodType {
  return z.strictObject(Object.fromEntries(fields.map((field) => {
    const schema = zodFrom(field.schema);
    return [field.name, field.required ? schema : schema.optional()];
  })));
}

function zodFrom(schema: Record<string, unknown>): z.ZodType {
  return z.fromJSONSchema(schema, { defaultTarget: 'openapi-3.0' });
}

function gapsOf(route: string, operation: Record<string, unknown> | undefined): FieldGap[] {
  if (!operation) return [{ kind: 'fora_do_contrato' }];
  const gaps: FieldGap[] = [];
  const text = typeof operation.description === 'string' ? operation.description : '';
  if (route.startsWith('POST ')) {
    if (!requestBodySchema(operation)) gaps.push({ kind: 'corpo', ...detail(/Corpo\b[^.]*/u.exec(text)) });
  } else if (operation['x-sem-filtros'] !== true && !parametersOf(operation).some((item) => item.in === 'query')) {
    const prose = /(?:Query|Filtros?|Mesmos filtros)\b[^.]*/u.exec(text);
    if (prose) gaps.push({ kind: 'filtros_so_em_texto', ...detail(prose) });
    // Consulta de um registro só (`/:id` no fim) não costuma ter filtro; a de lista, sim.
    else if (!/:\w+$/u.test(route)) gaps.push({ kind: 'filtros_nao_declarados' });
  }
  if (!describesResponse(operation)) gaps.push({ kind: 'resposta' });
  return gaps;
}

function detail(match: RegExpExecArray | null): { detail?: string } {
  return match ? { detail: match[0].trim().slice(0, 300) } : {};
}

function describesResponse(operation: Record<string, unknown>): boolean {
  const responses = isRecord(operation.responses) ? operation.responses : {};
  return Object.entries(responses).some(([status, response]) => {
    if (!status.startsWith('2') || !isRecord(response)) return false;
    const schema = jsonContentSchema(response);
    if (!schema) return false;
    // O envelope { success, data } sozinho não descreve nada: conta o que há dentro de `data`.
    const data = isRecord(schema.properties) ? schema.properties.data : undefined;
    const inner = isRecord(data) ? data : schema;
    return isRecord(inner.properties) || isRecord(inner.items);
  });
}
