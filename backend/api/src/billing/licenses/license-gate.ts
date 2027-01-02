import { isOfflineSaleWithinTolerance } from '../../pos/offline-sync/offline-sync.types.js';

/**
 * Rotas que gravam e continuam abertas para quem está SEM assinatura válida.
 *
 * A regra é a contrária: toda rota que grava (POST, PUT, PATCH, DELETE), com empresa na sessão, exige assinatura em dia; rota
 * nova nasce conferida (`plugins/license-gate.ts`). Só fica de fora o que está aqui, com o motivo, e as rotas da própria conta
 * da pessoa (login, senha, aparelhos, preferências, pedido LGPD), que não são dado da empresa.
 * O critério: sem assinatura não se cria compromisso novo; concluir, corrigir, cancelar ou interromper o que já existe continua, e
 * ler, exportar e desligar ficam sempre abertos. Conciliação, entrada de dinheiro no caixa e venda nova não entram.
 * O teste billing-license-write-gate varre as rotas registradas e reprova entrada sem rota ou lista que cresce demais.
 */
const COBRANCA = 'Contratar, trocar, cancelar ou pagar a assinatura: é o caminho para regularizar.';
const COMECO = 'Primeiros passos da conta, antes ou durante a contratação; não emite, não vende e não movimenta dinheiro.';
const LEITURA = 'Só leitura ou exportação dos próprios dados (vem por POST pelo tamanho do pedido); a DEC-65 mantém liberada.';
const LGPD = 'Direito do titular de dados (LGPD): vale com ou sem assinatura.';
const ARQUIVO = 'Apagar arquivo ou registro que pode ter dado pessoal de cliente: atende pedido de exclusão do titular (LGPD).';
const ACESSO = 'Tirar ou reduzir o acesso de uma pessoa é segurança; não abre vaga nem cria usuário.';
const DESLIGAR = 'Desligar conexão, credencial, link, cobrança ou emissão automática: quem deixou de pagar precisa poder parar o que ligou.';
const OBRIGACAO = 'Concluir, corrigir, cancelar ou devolver o que já existe: há prazo legal, mercadoria ou dinheiro de terceiro, e não cria operação nova.';

export const LICENSE_GATE_EXEMPTIONS: Readonly<Record<string, string>> = {
  'POST /api/billing/checkout/session': COBRANCA,
  'POST /api/billing/portal/session': COBRANCA,
  'POST /api/billing/subscriptions/change-plan': COBRANCA,
  'POST /api/billing/subscriptions/plan-change/preview': COBRANCA,
  'POST /api/billing/subscriptions/plan-change/undo': COBRANCA,
  'POST /api/billing/subscriptions/cancel': COBRANCA,
  'POST /api/billing/subscriptions/reactivate': COBRANCA,
  'POST /api/billing/reconcile': COBRANCA,
  'POST /api/license/check-feature': 'Consulta se um recurso está liberado; é ela que informa a licença negada.',
  'POST /api/onboarding/profile/complete': COMECO,
  'POST /api/onboarding/operational/plan': COMECO,
  'POST /api/onboarding/operational/plan/review': COMECO,
  'POST /api/onboarding/operational/complete': COMECO,
  'POST /api/documents/:documentId/download-url': LEITURA,
  'POST /api/fiscal/v2/exports': LEITURA,
  'POST /api/fiscal/v2/documents/download-selection': LEITURA,
  'POST /api/reports/exports': LEITURA,
  'POST /api/reports/definitions/preview': LEITURA,
  'POST /api/privacy/subject-requests': LGPD,
  'POST /api/privacy/subject-requests/:id/complete': LGPD,
  'POST /api/privacy/subject-requests/:id/refuse': LGPD,
  'POST /api/privacy/subject-requests/:id/legal-decision': LGPD,
  'POST /api/privacy/legal-holds/:id/release': LGPD,
  'POST /api/parties/:id/legal-holds': LGPD,
  'POST /api/parties/:id/anonymize': LGPD,
  'DELETE /api/parties/:id': ARQUIVO,
  'DELETE /api/contacts/:id': ARQUIVO,
  'DELETE /api/users/:id': ARQUIVO,
  'DELETE /api/whatsapp/:id': ARQUIVO,
  'DELETE /api/documents/:id': ARQUIVO,
  'DELETE /api/documents/:documentId/file': ARQUIVO,
  'DELETE /api/assets/:id': ARQUIVO,
  'DELETE /api/finance/documents/:id/attachments/:attachmentId': ARQUIVO,
  'DELETE /api/service-orders/:id/photos/:attachmentId': ARQUIVO,
  'PUT /api/access/members/:userId': ACESSO,
  'PUT /api/access/profiles/:id': ACESSO,
  'DELETE /api/pos/advanced/operators/:id': ACESSO,
  'DELETE /api/inbox/members/:id': ACESSO,
  'DELETE /api/integration-connections/:providerId': DESLIGAR,
  'DELETE /api/integration-oauth/:providerId': DESLIGAR,
  'DELETE /api/whatsapp/meta/connection': DESLIGAR,
  'POST /api/whatsapp/evolution/disconnect': DESLIGAR,
  'DELETE /api/whatsapp/evolution/instance': DESLIGAR,
  'DELETE /api/finance/bank-connections/:id': DESLIGAR,
  'POST /api/finance/installments/:id/dunning/pause': DESLIGAR,
  'POST /api/finance/recurrences/:id/pause': DESLIGAR,
  'POST /api/finance/recurrences/:id/end': DESLIGAR,
  'POST /api/sales/contracts/:id/suspend': DESLIGAR,
  'POST /api/sales/contracts/:id/end': DESLIGAR,
  'POST /api/fiscal/v2/auto-issue/:establishmentId/disable': DESLIGAR,
  'DELETE /api/fiscal/v2/certificates/:establishmentId': DESLIGAR,
  'DELETE /api/sales/documents/:id/share': DESLIGAR,
  'DELETE /api/developer/api-keys/:id': DESLIGAR,
  'DELETE /api/developer/webhooks/:id': DESLIGAR,
  'DELETE /api/automation/rules/:id': DESLIGAR,
  'DELETE /api/automations/:id': DESLIGAR,
  'DELETE /api/contracts/:id': DESLIGAR,
  'DELETE /api/agents/:id': DESLIGAR,
  'DELETE /api/knowledge/:id': DESLIGAR,
  'DELETE /api/observability/integrations/:id': DESLIGAR,
  'DELETE /api/reports/schedules/:id': DESLIGAR,
  'POST /api/reports/schedules/:id/pause': DESLIGAR,
  'POST /api/agent-tool-operations/:operationId/cancel': DESLIGAR,
  'POST /api/pos/v2/devices/:id/deactivate': DESLIGAR,
  'POST /api/fiscal/documents/reconcile': OBRIGACAO,
  'POST /api/fiscal/documents/:id/refresh': OBRIGACAO,
  'POST /api/fiscal/documents/:id/cancel': OBRIGACAO,
  'POST /api/fiscal/v2/documents/:id/refresh': OBRIGACAO,
  'POST /api/fiscal/v2/documents/:id/cancel': OBRIGACAO,
  'POST /api/fiscal/v2/documents/:id/deliveries': OBRIGACAO,
  'POST /api/fiscal/v2/documents/:id/correction-letters/preview': OBRIGACAO,
  'POST /api/fiscal/v2/documents/:id/correction-letters': OBRIGACAO,
  'POST /api/fiscal/v2/documents/:id/mdfe/close/preview': OBRIGACAO,
  'POST /api/fiscal/v2/documents/:id/mdfe/close': OBRIGACAO,
  'POST /api/fiscal/v2/documents/:id/mdfe/drivers/preview': OBRIGACAO,
  'POST /api/fiscal/v2/documents/:id/mdfe/drivers': OBRIGACAO,
  'POST /api/fiscal/v2/number-voids/preview': OBRIGACAO,
  'POST /api/fiscal/v2/number-voids': OBRIGACAO,
  'POST /api/fiscal/v2/received/:id/manifestation': OBRIGACAO,
  'POST /api/finance/installments/:id/settle': OBRIGACAO,
  'POST /api/finance/settlements/:id/reverse': OBRIGACAO,
  'POST /api/finance/charges/:id/refresh': OBRIGACAO,
  'POST /api/finance/charges/:id/cancel': OBRIGACAO,
  'POST /api/finance/unapplied-payments/:id/resolve': OBRIGACAO,
  'POST /api/finance/refund-notices/:noticeId/retry': OBRIGACAO,
  'POST /api/finance/pix-mandates/:id/cancel': OBRIGACAO,
  'POST /api/finance/payment-batches/:id/items/:line/resolve': OBRIGACAO,
  'POST /api/finance/payment-batches/:id/items/:line/cancel-scheduled': OBRIGACAO,
  'POST /api/pos/registers/:id/close': OBRIGACAO,
  'POST /api/pos/registers/:id/reopen': OBRIGACAO,
  'DELETE /api/pos/advanced/suspended/:id': OBRIGACAO,
  'DELETE /api/pos/advanced/quotes/:id': OBRIGACAO,
  'DELETE /api/imports/:id': OBRIGACAO,
  'POST /api/pos/sales/:id/cancel': OBRIGACAO,
  'POST /api/pos/v2/shifts/:id/start-closing': OBRIGACAO,
  'POST /api/pos/v2/shifts/:id/close': OBRIGACAO,
  'POST /api/pos/v2/shifts/:id/force-close': OBRIGACAO,
  'POST /api/pos/v2/sales/:id/cancel': OBRIGACAO,
  'POST /api/pos/v2/sales/:id/receipt/prints': OBRIGACAO, // segunda via do comprovante
  'POST /api/pos/v2/offline-sales/:id/reverse': OBRIGACAO,
  'POST /api/pos/v2/tef/transactions/:id/check': OBRIGACAO,
  'POST /api/pos/v2/tef/transactions/:id/cancel': OBRIGACAO,
  'POST /api/fiscal/v2/documents/:id/retry': OBRIGACAO,
  'POST /api/fiscal/v2/documents/:id/returns': OBRIGACAO,
  'POST /api/fiscal/v2/documents/:id/returns/preview': OBRIGACAO,
  'POST /api/fiscal/v2/documents/:id/delivery-proof/cancel': OBRIGACAO,
  'POST /api/fiscal/v2/received/capture': OBRIGACAO,
  'POST /api/fiscal/v2/received/:id/returns': OBRIGACAO,
  'POST /api/fiscal/v2/received/:id/returns/preview': OBRIGACAO,
  'POST /api/fiscal/v2/auto-issue/pendings/:id/resolve': OBRIGACAO,
  'POST /api/pos/v2/shifts/:id/reopen': OBRIGACAO,
  'POST /api/pos/v2/shifts/:id/cancel-closing': OBRIGACAO,
  'POST /api/pos/v2/shifts/:id/accept-divergence': OBRIGACAO,
  'POST /api/pos/v2/devices/:id/heartbeat': OBRIGACAO,
  'POST /api/pos/v2/offline-sales/:id/stock-now': OBRIGACAO,
  'POST /api/pos/v2/offline-sales/:id/approve': OBRIGACAO,
  'POST /api/pos/v2/offline-sales/:id/contest': OBRIGACAO,
  // R27: só concluem o que já existe; nenhuma cria venda, nota, título ou cobrança (r27-conclui-sem-assinatura).
  'POST /api/sales/pending-stock-outputs/:saleId/complete': OBRIGACAO, // a mercadoria já saiu com a venda
  'POST /api/sales/pending-stock-returns/:returnId/sales/:saleId/complete': OBRIGACAO, // a mercadoria já voltou, e a nota de devolução já saiu
  'POST /api/finance/cancelled-returns/fix': OBRIGACAO,
  'POST /api/finance/late-facts/:id/resolve': OBRIGACAO,
  'POST /api/fiscal/v2/sale-note-marks': OBRIGACAO, // registra que a nota saiu por outro sistema ou é dispensada
  'POST /api/fiscal/v2/documents/:id/authority-divergences/review': OBRIGACAO, // a nota já está autorizada; só registra que alguém conferiu a diferença
  'POST /api/finance/payment-notices/:chargeId/retry': OBRIGACAO, // o cliente já pagou; pergunta de novo ao provedor e dá a baixa
  'POST /api/pos/advanced/returns': OBRIGACAO,
  'POST /api/purchases/returns': OBRIGACAO,
  'POST /api/purchases/returns/preview': OBRIGACAO,
  'POST /api/purchases/orders/:id/cancel': OBRIGACAO,
  'POST /api/purchases/orders/:id/reject': OBRIGACAO,
  'POST /api/purchases/quotations/:id/cancel': OBRIGACAO,
  'POST /api/purchases/receipts/:id/cancel': OBRIGACAO,
  'POST /api/purchases/receipts/:id/confirm': OBRIGACAO, // mercadoria já recebida; abrir recebimento novo exige assinatura
  'DELETE /api/demo-data': OBRIGACAO,
  'POST /api/sales/documents/:id/cancel': OBRIGACAO,
  'POST /api/sales/contracts/:id/adjustments/:adjId/reject': OBRIGACAO,
  'POST /api/commissions/payouts/:id/cancel': OBRIGACAO,
  'POST /api/service-orders/:id/cancel': OBRIGACAO,
  'POST /api/service-orders/:id/acceptance': OBRIGACAO,
  'POST /api/service-orders/:id/parts/returns': OBRIGACAO,
  'POST /api/service-orders/:id/labor/:entryId/stop': OBRIGACAO,
  'POST /api/service-orders/:id/labor/:entryId/cancel': OBRIGACAO,
  'POST /api/finance/payment-batches/:id/cancel': OBRIGACAO,
  'POST /api/finance/payment-batches/:id/reject': OBRIGACAO,
  'POST /api/finance/installments/cancel': OBRIGACAO,
  'POST /api/finance/transfers/:id/reverse': OBRIGACAO,
  'POST /api/inventory/v2/counts/:id/close': OBRIGACAO,
  'POST /api/inventory/v2/counts/:id/approve': OBRIGACAO,
  'POST /api/inventory/v2/counts/:id/cancel': OBRIGACAO,
  'POST /api/inventory/v2/movements/:id/reverse': OBRIGACAO,
  'POST /api/inventory/v2/production-orders/:id/complete': OBRIGACAO,
  'POST /api/inventory/v2/production-orders/:id/cancel': OBRIGACAO,
  'POST /api/inventory/v2/production-orders/:id/reverse': OBRIGACAO,
  'POST /api/inventory/v2/transfers/:id/complete': OBRIGACAO,
  'POST /api/inventory/v2/transfers/:id/cancel': OBRIGACAO,
  'POST /api/inventory/v2/reservations/:id/release': OBRIGACAO,
  'POST /api/inventory/v2/blocks/:id/release': OBRIGACAO,
  'DELETE /api/documents/shares/:shareId': 'Encerrar um link público de documento: fechar o que está exposto não pode depender de pagamento.',
  'PATCH /api/users/:id/membership': 'Tirar o acesso de quem saiu da empresa é segurança; incluir gente nova continua barrado pela cota (402).',
};

type Body = Readonly<Record<string, unknown>>;
type LicenseGateCondition = {
  reason: string;
  /** Decide pelo corpo já lido; `lostAt` = quando a empresa perdeu o acesso (undefined = não dá para saber). */
  accepts: (body: Body, lostAt: string | undefined) => boolean;
  /** Além do corpo: a pessoa do cadastro (:id) tem pedido de correção em aberto (LGPD, art. 18). */
  correctionRequest?: true;
};

const is = (field: string, ...values: unknown[]) => (body: Body) => values.includes(body[field]);
/** Dado cadastral da pessoa. Papel, limite de crédito, preço, vendedor, prazo, etiqueta e anotação são da operação: fora. */
const PERSONAL_FIELDS: ReadonlySet<string> = new Set([
  'name', 'tradeName', 'document', 'email', 'phone', 'mobile', 'birthDate', 'addresses', 'contacts',
  'stateRegistration', 'stateRegistrationUf', 'municipalRegistration', 'foreignTaxId', 'foreignTaxIdAbsenceReason',
]);
const onlyPersonalData = (body: Body) => Object.keys(body).length > 0 && Object.keys(body).every((field) => PERSONAL_FIELDS.has(field));
const onlyPauses = (body: Body) => body.status === 'paused' && Object.keys(body).length === 1;

/** Rotas em que a mesma chamada pode concluir/desligar ou criar: sem assinatura, só passa o pedido que conclui ou desliga. */
export const LICENSE_GATE_CONDITIONS: Readonly<Record<string, LicenseGateCondition>> = {
  'POST /api/pos/v2/shifts/:id/cash-movements': {
    reason: 'Retirar o dinheiro do caixa que já estava aberto; pôr dinheiro (suprimento) exige assinatura.',
    accepts: is('type', 'sangria'),
  },
  'POST /api/pos/v2/devices/:id/sales': {
    reason: 'Venda feita sem internet antes de a assinatura acabar (mais a tolerância da fila do aparelho); venda nova exige assinatura.',
    accepts: (body, lostAt) => {
      const offline = body.offline as { soldAt?: unknown } | null | undefined;
      return lostAt !== undefined && isOfflineSaleWithinTolerance(offline?.soldAt, lostAt);
    },
  },
  'POST /api/service-orders/:id/transition': {
    reason: 'Concluir a ordem de serviço que já existe; agendar ou voltar a executar exige assinatura.',
    accepts: is('to', 'aguardando_aceite', 'concluida'),
  },
  'POST /api/appointments/:id/status': {
    reason: 'Concluir ou cancelar o compromisso que já existe; confirmar ou reabrir exige assinatura.',
    accepts: is('status', 'concluido', 'cancelado', 'faltou'),
  },
  'PATCH /api/automation/rules/:id': {
    reason: 'Pausar a automação; ligar ou mudar o que ela faz exige assinatura.',
    accepts: onlyPauses,
  },
  'PATCH /api/automations/:id': {
    reason: 'Pausar a automação pelo cadastro antigo; ligar ou mudar o que ela faz exige assinatura.',
    accepts: onlyPauses,
  },
  'PATCH /api/agents/:id': {
    reason: 'Desativar o agente de IA; ativar ou mudar um agente ativo exige assinatura.',
    accepts: is('active', false),
  },
  'PUT /api/agents/:agentId/tools/:toolName': {
    reason: 'Tirar uma ferramenta do agente de IA; dar ferramenta exige assinatura.',
    accepts: is('enabled', false),
  },
  'PATCH /api/developer/webhooks/:id': {
    reason: 'Desativar o envio automático de eventos; ativar exige assinatura.',
    accepts: is('active', false),
  },
  'POST /api/developer/api-keys/:id/toggle': {
    reason: 'Desativar a chave de API; ativar exige assinatura.',
    accepts: is('active', false),
  },
  'POST /api/developer/webhooks/:id/toggle': {
    reason: 'Desativar o envio automático de eventos pelo botão; ativar exige assinatura.',
    accepts: is('active', false),
  },
  'PATCH /api/parties/:id': {
    reason: 'Corrigir o dado cadastral de quem pediu a correção (LGPD), enquanto o pedido estiver em aberto; o resto do cadastro exige assinatura.',
    accepts: onlyPersonalData,
    correctionRequest: true,
  },
  'PATCH /api/observability/integrations/:id': {
    reason: 'Desligar o envio para a ferramenta de monitoramento; ligar exige assinatura.',
    accepts: is('enabled', false),
  },
  'PATCH /api/modules/:id': {
    reason: 'Desligar um módulo da empresa; ligar exige assinatura.',
    accepts: is('enabled', false),
  },
  'POST /api/modules': {
    reason: 'Desligar um módulo que ainda não tinha estado salvo; ligar exige assinatura.',
    accepts: (body) => body.recordType === 'module_state' && body.enabled === false,
  },
  'PUT /api/finance/dunning-policy': {
    reason: 'Desligar a régua de cobrança; ligar exige assinatura.',
    accepts: is('active', false),
  },
  'PUT /api/parties/:id/dunning-prefs': {
    reason: 'Registrar que o cliente não quer mais receber cobrança (LGPD); voltar a enviar exige assinatura.',
    accepts: is('optedOut', true),
  },
  'PUT /api/agent-tool-kill-switch': {
    reason: 'Parar as ações da Sofia; religar exige assinatura.',
    accepts: is('disabled', true),
  },
  'PUT /api/fiscal/v2/received/settings/:establishmentId/auto-acknowledge': {
    reason: 'Desligar a ciência automática; ligar exige assinatura.',
    accepts: is('enabled', false),
  },
};

export function licenseGateCondition(method: string, path: string): LicenseGateCondition | undefined {
  const route = `${method.toUpperCase()} ${path}`;
  return Object.hasOwn(LICENSE_GATE_CONDITIONS, route) ? LICENSE_GATE_CONDITIONS[route] : undefined;
}

/** Conta da própria pessoa: login, sessões, senha, chaves de acesso, perfil, avisos do aparelho, pedido LGPD e preferências da tela. */
const OWN_ACCOUNT_PREFIXES = [
  '/api/auth', '/api/profile', '/api/push', '/api/privacy/erasure-requests',
  '/api/workspace/favorites', '/api/workspace/recents', '/api/workspace/preferences',
] as const;
const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

export function isReadMethod(method: string): boolean {
  return READ_METHODS.has(method.toUpperCase());
}

/** `path` é o molde da rota que casou (nunca o endereço cru, que aceita grafias codificadas). */
export function isLicenseGateExempt(method: string, path: string): boolean {
  if (Object.hasOwn(LICENSE_GATE_EXEMPTIONS, `${method.toUpperCase()} ${path}`)) return true;
  return OWN_ACCOUNT_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}
