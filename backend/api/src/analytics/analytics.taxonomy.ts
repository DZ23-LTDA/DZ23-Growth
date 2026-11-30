/**
 * Taxonomia canônica de eventos do DZ23.
 *
 * Esta é a fonte única: nome, etapa do funil, o que prova o evento, e quais
 * propriedades podem sair daqui. O serviço filtra contra `properties` desta
 * tabela — o call site não consegue vazar um campo novo por descuido.
 *
 * `observability` é a parte honesta: SERVER_OBSERVABLE é o que o servidor
 * comprova sozinho. CLIENT_REQUIRED é comportamento visual do visitante, que
 * server-side não vê. Eventos CLIENT_REQUIRED ficam declarados e NÃO emitidos —
 * fingir medi-los server-side produziria número falso.
 */

export type AnalyticsObservability = 'SERVER_OBSERVABLE' | 'CLIENT_REQUIRED';

/** Etapas do funil VISITANTE → … → PRIMEIRO VALOR. Só as que já dá para medir. */
export type AnalyticsFunnelStage =
  | 'cadastro'
  | 'empresa'
  | 'onboarding'
  | 'plano'
  | 'checkout'
  | 'pagamento'
  | 'ativacao'
  | 'primeiro_valor'
  | 'retencao'
  | 'visitante';

export type AnalyticsEventDefinition = {
  readonly name: string;
  readonly observability: AnalyticsObservability;
  readonly stage: AnalyticsFunnelStage;
  /** O fato que autoriza a emissão. Se o call site não prova isto, não emite. */
  readonly provenBy: string;
  /** Allowlist de propriedades. Qualquer outra chave é descartada pelo serviço. */
  readonly properties: readonly string[];
};

const IDENTITY_PROPERTIES = ['tenant_id', 'company_id'] as const;

export const ANALYTICS_TAXONOMY = [
  {
    name: 'signup_completed',
    observability: 'SERVER_OBSERVABLE',
    stage: 'cadastro',
    provenBy: 'AccountFlowService.register retornou ok — conta persistida.',
    properties: [...IDENTITY_PROPERTIES, 'signup_method'],
  },
  {
    name: 'login_succeeded',
    observability: 'SERVER_OBSERVABLE',
    stage: 'ativacao',
    provenBy: 'AuthenticateUserUseCase concluiu com membership resolvido.',
    properties: [...IDENTITY_PROPERTIES, 'auth_provider', 'effective_role', 'session_issued'],
  },
  {
    name: 'tenant_provisioned',
    observability: 'SERVER_OBSERVABLE',
    stage: 'empresa',
    provenBy: 'checkout.session.completed do tipo tenant_provisioning aplicado.',
    properties: [...IDENTITY_PROPERTIES, 'plan_code', 'billing_provider', 'checkout_session_id'],
  },
  {
    name: 'onboarding_completed',
    observability: 'SERVER_OBSERVABLE',
    stage: 'onboarding',
    provenBy: 'Recibo de onboarding gravado com o evento de auditoria onboarding.completed.',
    properties: [
      ...IDENTITY_PROPERTIES,
      'activation_status',
      'business_type',
      'activated_modules_count',
      'unavailable_modules_count',
    ],
  },
  {
    name: 'checkout_started',
    observability: 'SERVER_OBSERVABLE',
    stage: 'checkout',
    provenBy: 'Sessão de checkout criada no provedor de pagamento.',
    properties: [
      ...IDENTITY_PROPERTIES,
      'plan_code',
      'interval',
      'billing_provider',
      'checkout_scope',
      'checkout_session_id',
    ],
  },
  {
    name: 'payment_confirmed',
    observability: 'SERVER_OBSERVABLE',
    stage: 'pagamento',
    provenBy: 'invoice.paid reconciliado no webhook — não é a página de sucesso.',
    properties: [...IDENTITY_PROPERTIES, 'plan_code', 'billing_provider'],
  },
  {
    name: 'subscription_activated',
    observability: 'SERVER_OBSERVABLE',
    stage: 'ativacao',
    provenBy: 'Assinatura passou a status active após reconciliação do webhook.',
    properties: [...IDENTITY_PROPERTIES, 'plan_code', 'billing_provider'],
  },
  {
    name: 'subscription_cancelled',
    observability: 'SERVER_OBSERVABLE',
    stage: 'retencao',
    provenBy: 'customer.subscription.deleted reconciliado, ou cancelamento explícito.',
    properties: [...IDENTITY_PROPERTIES, 'plan_code', 'billing_provider', 'cancel_at_period_end'],
  },
  {
    name: 'web_vital_reported',
    observability: 'SERVER_OBSERVABLE',
    stage: 'visitante',
    provenBy:
      'Medição do próprio navegador do visitante, enviada ao endpoint público de '
      + 'web vitals. O servidor não mede LCP, CLS nem INP — ele recebe o que o '
      + 'PerformanceObserver do navegador apurou, e valida antes de aceitar.',
    properties: ['metrica', 'valor', 'avaliacao', 'rota', 'tipo_de_conexao', 'e_movel'],
  },
  // ── CLIENT_REQUIRED — declarados, nunca emitidos server-side ───────────────
  {
    name: 'landing_cta_clicked',
    observability: 'CLIENT_REQUIRED',
    stage: 'visitante',
    provenBy: 'Clique que não gera request próprio. Servidor não observa.',
    properties: ['cta_id'],
  },
  {
    name: 'whatsapp_contact_started',
    observability: 'CLIENT_REQUIRED',
    stage: 'visitante',
    provenBy:
      'O CTA aponta direto para wa.me. Medir server-side exigiria redirect próprio, '
      + 'que colocaria a API no caminho do contato do visitante.',
    properties: ['cta_id'],
  },
  {
    name: 'landing_section_viewed',
    observability: 'CLIENT_REQUIRED',
    stage: 'visitante',
    provenBy: 'Scroll/viewport. Puramente local ao navegador.',
    properties: ['section_id'],
  },
] as const satisfies readonly AnalyticsEventDefinition[];

export type AnalyticsEventName = typeof ANALYTICS_TAXONOMY[number]['name'];

const BY_NAME = new Map<string, AnalyticsEventDefinition>(
  ANALYTICS_TAXONOMY.map((definition) => [definition.name, definition]),
);

export function analyticsEventDefinition(name: string): AnalyticsEventDefinition | undefined {
  return BY_NAME.get(name);
}

export function serverObservableEvents(): readonly AnalyticsEventDefinition[] {
  return ANALYTICS_TAXONOMY.filter((definition) => definition.observability === 'SERVER_OBSERVABLE');
}

export function clientRequiredEvents(): readonly AnalyticsEventDefinition[] {
  return ANALYTICS_TAXONOMY.filter((definition) => definition.observability === 'CLIENT_REQUIRED');
}
