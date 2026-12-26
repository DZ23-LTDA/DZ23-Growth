import { SofiaContextBuilder } from '../context/sofia-context.builder.js';
import { redactAiMemoryContent } from '../../memory/index.js';
import { buildSofiaSystemPrompt, buildSofiaUserPrompt } from './sofia-enterprise.prompt.js';
import { PlanLicenseRequiredError } from '../../../billing/usage/plan-limit.service.js';
import { conversationMemoryId } from '../memory/forget-record-memory.js';
import { conversationMarks, isCustomerText } from '../memory/sofia-memory-marks.js';
import { isStaffRoute } from './sofia-channel-context.js';
import { guardSofiaOutput } from './sofia-output-guard.js';

import type { ConfigService } from '../../../config/config.service.js';
import type { FeatureCheckResult, PlanLimitsResult } from '../../../billing/index.js';
import type { SofiaMemoryEngine } from '../memory/sofia-memory.engine.js';
import type { SofiaContextItem } from '../memory/sofia-memory.types.js';
import type { SofiaOrchestratorService } from '../orchestrator/sofia-orchestrator.service.js';
import type { SofiaChannelRoute } from '../orchestrator/sofia-orchestrator.types.js';
import type {
  SofiaEnterpriseDecision,
  SofiaEnterpriseInput,
  SofiaEnterpriseIntent,
  SofiaEnterprisePlanStep,
  SofiaEnterpriseDomainModule,
  SofiaLlmGenerateInput,
  SofiaLlmGenerateResult,
  SofiaLlmProvider,
} from './sofia-enterprise.types.js';
import type { AiMemoryModule } from '../../memory/index.js';
import type { SofiaEnterpriseActionsService } from './sofia-enterprise.actions.js';
import type { SofiaMultimodalAnalysis, SofiaMultimodalService } from './multimodal/index.js';

const contextModules: SofiaEnterpriseDomainModule[] = [
  'support',
  'customers',
  'products',
  'contracts',
  'financial',
  'appointments',
  'crm',
  'documents',
  'billing',
  'tickets',
  'workflow',
];

const aiMemoryModuleByDomain: Readonly<Record<SofiaEnterpriseDomainModule, AiMemoryModule>> = {
  support: 'support',
  customers: 'customers',
  products: 'products',
  contracts: 'contracts',
  financial: 'financial',
  appointments: 'appointments',
  crm: 'customers',
  documents: 'documents',
  billing: 'financial',
  tickets: 'support',
  workflow: 'support',
};

export type SofiaEnterpriseServiceOptions = {
  maxContextItems?: number;
  scoreThreshold?: number;
  featurePolicy?: SofiaFeaturePolicyProvider;
  tenantLlmProvider?: SofiaLlmProvider;
  /**
   * D18/D6b: gasta uma mensagem da cota mensal da Sofia da empresa antes de
   * chamar o modelo. Lança erro com code PLAN_LIMIT_REACHED (ou
   * BILLING_LICENSE_REQUIRED) quando a cota acabou: aí não há chamada ao LLM.
   * BILLING_LICENSE_REQUIRED fora do chat web sobe como erro (F0-G2): nada é enviado.
   */
  consumeMessageQuota?: (scope: { tenantId: string; companyId: string }) => Promise<void>;
  /**
   * F0-D6c: devolve a mensagem gasta quando o provedor falhou e quem respondeu
   * foi a resposta pronta (sem modelo, sem custo para a empresa).
   */
  refundMessageQuota?: (scope: { tenantId: string; companyId: string }) => Promise<void>;
  /**
   * F0-G3 item 2: sem `featurePolicy` (app sem módulo de cobrança) a Sofia recusa nos canais
   * do cliente final. Esta opção libera SÓ em NODE_ENV=test e só quando passada de propósito
   * (testes de unidade que não exercitam cobrança). Fora de teste ela é ignorada.
   */
  allowWithoutBillingInTest?: boolean;
  logger?: {
    info?(payload: Record<string, unknown>, message: string): void;
    warn(payload: Record<string, unknown>, message: string): void;
  };
};

export type SofiaFeaturePolicyProvider = {
  checkFeature(input: {
    tenantId: string;
    companyId: string;
    featureKey: string;
    actorId?: string;
    actorRole?: string;
    requestId?: string;
  }): Promise<FeatureCheckResult>;
  getPlanLimits(input: {
    tenantId: string;
    companyId: string;
    actorId?: string;
    actorRole?: string;
    requestId?: string;
  }): Promise<PlanLimitsResult>;
};

type SofiaHandoffReason = 'requested_human' | 'low_confidence' | 'unsupported_media' | 'sensitive_intent' | 'auto_reply_disabled' | 'license_denied';

const NEUTRAL_QUOTA_REPLY = 'Obrigado pela mensagem! Um atendente vai continuar o seu atendimento em breve.';

const sofiaFeatureKeys = [
  'sofia.ai',
  'sofia.memory',
  'whatsapp.evolution',
  'automations.core',
  'integrations.core',
  'analytics.advanced',
] as const;

export class SofiaEnterpriseService {
  constructor(
    private readonly config: ConfigService,
    private readonly orchestrator: SofiaOrchestratorService,
    private readonly memory: SofiaMemoryEngine | undefined,
    private readonly llm: SofiaLlmProvider,
    private readonly multimodal?: SofiaMultimodalService,
    private readonly actions?: SofiaEnterpriseActionsService,
    private readonly options: SofiaEnterpriseServiceOptions = {},
  ) {}

  async process(input: SofiaEnterpriseInput): Promise<SofiaEnterpriseDecision> {
    const channelKey = input.event.channelKey ?? input.event.phoneNumberId;
    if (!channelKey) {
      return { action: 'skip', reason: 'missing_channel_key', auditStatus: 'skipped' };
    }

    const route = input.event.resolvedRoute
      ?? await this.orchestrator.resolveRoute(input.event.provider, channelKey);
    if (!route) {
      return { action: 'skip', reason: 'route_not_found', auditStatus: 'skipped' };
    }

    // F0-G3 item 2: rota de canal do cliente final (WhatsApp, Evolution, API pública) sem
    // empresa não tem licença nem cota a conferir. Recusa ANTES de qualquer efeito: sem
    // registro de entrada, fila humana, memória, modelo ou follow-up. O web_chat segue como era.
    if (!route.companyId && route.provider !== 'web_chat') {
      this.options.logger?.warn({ tenantId: route.tenantId, routeId: route.id, provider: route.provider }, 'sofia channel route without company refused');
      throw new PlanLicenseRequiredError();
    }

    if (await this.orchestrator.hasConversationLog(input.message.messageId, 'in', route.tenantId)) {
      return { action: 'skip', reason: 'duplicate', auditStatus: 'skipped' };
    }

    const licenseGate = await this.checkSofiaAccess(route, input.requestId);
    if (!licenseGate.allowed) {
      if (!input.deferInboundCommit) await this.logInbound(input, route);
      return this.handoff(
        input,
        route,
        'license_denied',
        'support',
        0.95,
        licenseGate.context,
        [
          { tool: 'check_license', reason: `Auto resposta bloqueada por politica de licenca: ${licenseGate.reasonCode}.` },
          { tool: 'enqueue_human', reason: 'Encaminhar para revisao humana sem acionar resposta automatica da Sofia.' },
        ],
      );
    }

    const analysisStartedAt = Date.now();
    const analysis = await this.analyzeMessage(input, route);
    const text = analysis.text;
    if (!input.deferInboundCommit) await this.logInbound(input, route, analysis);
    await this.logMultimodalAnalysis(input, route, analysis, Date.now() - analysisStartedAt);

    if (!route.autoReplyEnabled) {
      return this.handoff(input, route, 'auto_reply_disabled', 'support', 0.9, [], undefined, analysis);
    }

    const textOnlyReply = SOFIA_TEXT_ONLY_REPLIES[input.message.type];
    if (textOnlyReply) {
      // F0-B5b (D22) e F0-B6 (DEC-45): a Sofia da v1 não transcreve áudio nem lê imagem ou documento.
      // Em vez de deixar o LLM adivinhar o conteúdo, ela responde pedindo que a pessoa escreva a
      // mensagem. O arquivo recebido continua guardado na conversa (artifacts.inputMedia).
      return {
        action: 'reply',
        replyText: textOnlyReply,
        route,
        intent: 'support',
        confidence: 0.9,
        context: [],
        plan: [
          { tool: 'route_channel', reason: 'Resolver tenant, company e projeto a partir do canal recebido.' },
          { tool: 'send_channel_reply', reason: 'Pedir que o contato envie a mensagem em texto: a Sofia só lê texto.' },
        ],
        ...(Object.keys(analysis.artifacts).length > 0 ? { artifacts: analysis.artifacts } : {}),
        auditStatus: 'answered',
      };
    }

    const intent = classifyIntent(text, input.message.type);
    const confidence = estimateConfidence(text, intent, input.message.type, analysis.provider);
    const context = await this.buildContext(route, text || input.message.type);
    const actionContext = await this.buildActionContext(route, intent, text || input.message.type, senderOf(input));
    const licenseContext = await this.buildLicenseContext(route, input.requestId);
    const enterpriseContext = [...licenseContext, ...context, ...actionContext]
      .sort((left, right) => right.score - left.score)
      .slice(0, this.options.maxContextItems ?? 8);
    const plan = buildPlan(intent, enterpriseContext, actionContext.length > 0, licenseContext.length > 0);

    if (shouldHandoff(text, intent, confidence, input.message.type, analysis.provider)) {
      return this.handoff(input, route, handoffReason(text, intent, confidence, input.message.type), intent, confidence, enterpriseContext, plan, analysis);
    }

    const generated = await this.generateReply({
      route,
      ...(input.event.contactName ? { contactName: input.event.contactName } : {}),
      text: text || mediaFallbackText(input.message.type),
      intent,
      context: enterpriseContext,
      plan,
      history: input.event.conversationHistory ?? [],
    });
    // SEG-13: o texto do modelo só sai (e só é lembrado) depois da guarda de saída.
    const history = input.event.conversationHistory ?? [];
    const replyText = guardSofiaOutput(generated.text, {
      platformUrls: [this.config.get('APP_PUBLIC_URL')],
      ownText: [text, input.event.contactName ?? '', ...history.filter((entry) => entry.role === 'user').map((entry) => entry.content)].join('\n'),
      // No chat da equipe, o texto que um cliente escreveu não autoriza endereço, telefone nem documento na resposta.
      companyText: enterpriseContext.filter((item) => !(isStaffRoute(route) && isCustomerText(item))).map((item) => item.content).join('\n'),
    }) || fallbackReply(intent, enterpriseContext.length > 0);

    await this.rememberConversation(route, input, replyText, text, intent, confidence, enterpriseContext);
    await this.createSalesFollowUp(route, input, intent, text, replyText);

    return {
      action: 'reply',
      replyText,
      route,
      intent,
      confidence,
      context: enterpriseContext,
      plan,
      ...(Object.keys(analysis.artifacts).length > 0 ? { artifacts: analysis.artifacts } : {}),
      ...(generated.provider !== 'disabled' ? { llm: { provider: generated.provider, ...(generated.model ? { model: generated.model } : {}), ...(generated.usage ? { usage: generated.usage } : {}) } } : {}),
      auditStatus: 'answered',
    };
  }

  async recordOutbound(input: SofiaEnterpriseInput, decision: SofiaEnterpriseDecision, outboundMessageId: string, messageType = 'text'): Promise<void> {
    if (decision.action === 'skip') {
      return;
    }

    await this.orchestrator.logConversation({
      tenantId: decision.route.tenantId,
      ...(decision.route.companyId ? { companyId: decision.route.companyId } : {}),
      project: decision.route.project,
      contactWaId: input.event.contactWaId ?? input.message.from,
      direction: 'out',
      messageId: outboundMessageId,
      messageType,
      intent: decision.intent,
      confidence: decision.confidence,
      provider: input.event.provider,
      status: decision.auditStatus,
      ...(decision.action === 'reply' && decision.llm ? {
        llmProvider: decision.llm.provider,
        ...(decision.llm.model ? { llmModel: decision.llm.model } : {}),
        ...(decision.llm.usage ?? {}),
      } : {}),
      rawEventHash: input.event.rawEventHash,
    });
    await this.actions?.syncInboxThread({
      route: decision.route,
      messageId: outboundMessageId,
      contactWaId: input.event.contactWaId ?? input.message.from,
      ...(input.event.contactName ? { contactName: input.event.contactName } : {}),
      direction: 'out',
      body: decision.replyText,
      messageType,
    });
  }

  async recordInbound(input: SofiaEnterpriseInput, route: SofiaChannelRoute): Promise<void> {
    await this.logInbound(input, route);
  }

  async recordDeliveryFailure(
    input: SofiaEnterpriseInput,
    decision: SofiaEnterpriseDecision,
    reasonCode: string,
    messageType = 'text',
  ): Promise<void> {
    if (decision.action === 'skip') {
      return;
    }

    const failureMessageId = `${input.message.messageId}:delivery_failed`;
    const contactWaId = input.event.contactWaId ?? input.message.from;

    await this.orchestrator.logConversation({
      tenantId: decision.route.tenantId,
      ...(decision.route.companyId ? { companyId: decision.route.companyId } : {}),
      project: decision.route.project,
      contactWaId,
      direction: 'out',
      messageId: failureMessageId,
      messageType,
      intent: decision.intent,
      confidence: decision.confidence,
      provider: input.event.provider,
      status: 'delivery_failed',
      rawEventHash: input.event.rawEventHash,
    });

    await this.orchestrator.enqueueHuman({
      tenantId: decision.route.tenantId,
      ...(decision.route.companyId ? { companyId: decision.route.companyId } : {}),
      project: decision.route.project,
      contactWaId,
      ...(input.event.contactName ? { contactName: input.event.contactName } : {}),
      messageId: failureMessageId,
      messageText: `Falha de entrega no canal ${input.event.provider}: ${reasonCode}`,
      reason: 'error',
      intent: decision.intent,
      confidence: decision.confidence,
    });

    await this.actions?.createHumanHandoffTask({
      route: decision.route,
      messageId: failureMessageId,
      contactWaId,
      ...(input.event.contactName ? { contactName: input.event.contactName } : {}),
      intent: decision.intent,
      reason: 'delivery_failed',
      messageText: `Falha de entrega no canal ${input.event.provider}: ${reasonCode}`,
    });
  }

  private async buildContext(route: SofiaChannelRoute, query: string): Promise<SofiaContextItem[]> {
    if (!this.memory || !query.trim()) {
      return [];
    }

    const builder = new SofiaContextBuilder(this.memory);
    const items: SofiaContextItem[] = [];
    // F1-FIX14: com o serviço de ações (o de produção sempre tem), a memória segue o mesmo acesso
    // dos registros: módulo cujo recurso o acesso não vê (financeiro, contratos, documentos no
    // atendimento; o que o perfil não vê no chat autenticado) não é consultado.
    // F1-FIX17 item 7: sem o serviço de ações não se sabe o que o acesso vê: nenhum módulo (falha fechada).
    const allowed: ReadonlySet<string> = typeof this.actions?.allowedMemoryModules === 'function' ? await this.actions.allowedMemoryModules(route) : new Set<string>();
    const memoryModules = Array.from(new Set(contextModules.map((module) => aiMemoryModuleByDomain[module])))
      .filter((module) => allowed.has(module));

    for (const module of memoryModules) {
      try {
        const results = await builder.build({
          tenantId: route.tenantId,
          ...(route.companyId ? { companyId: route.companyId } : {}),
          module,
          query,
          topK: 3,
          scoreThreshold: this.options.scoreThreshold ?? this.config.get('AI_MEMORY_SCORE_THRESHOLD'),
        });
        for (const item of results) {
          const current = await this.actions?.currentMemoryItem(route, item);
          if (current) items.push(current);
        }
      } catch {
        continue;
      }
    }

    return items
      .sort((left, right) => right.score - left.score)
      .slice(0, this.options.maxContextItems ?? 6);
  }

  private async checkSofiaAccess(route: SofiaChannelRoute, requestId?: string): Promise<{
    allowed: boolean;
    reasonCode: string;
    context: SofiaContextItem[];
  }> {
    const featurePolicy = this.options.featurePolicy;
    if (!featurePolicy || !route.companyId) {
      // F0-G3 item 2: sem módulo de cobrança, os canais do cliente final fecham em falha
      // (handoff sem modelo, memória ou follow-up). Só o web_chat e o ambiente de teste
      // configurado explicitamente seguem liberados. Rota de canal sem empresa já foi recusada.
      if (route.provider === 'web_chat' || this.billingOptionalInTest()) {
        return { allowed: true, reasonCode: 'SOFIA_FEATURE_POLICY_NOT_CONFIGURED', context: [] };
      }
      return { allowed: false, reasonCode: 'SOFIA_BILLING_NOT_CONFIGURED', context: [policyUnavailableContext(route)] };
    }

    try {
      const result = await featurePolicy.checkFeature({
        tenantId: route.tenantId,
        companyId: route.companyId,
        featureKey: 'sofia.ai',
        actorId: 'sofia-enterprise',
        actorRole: 'system',
        ...(requestId ? { requestId } : {}),
      });

      return {
        allowed: result.allowed,
        reasonCode: result.reasonCode,
        context: [featureCheckToContext(route, result)],
      };
    } catch {
      return {
        allowed: false,
        reasonCode: 'SOFIA_FEATURE_POLICY_UNAVAILABLE',
        context: [policyUnavailableContext(route)],
      };
    }
  }

  private billingOptionalInTest(): boolean {
    return this.options.allowWithoutBillingInTest === true && this.config.get('NODE_ENV') === 'test';
  }

  private async buildLicenseContext(route: SofiaChannelRoute, requestId?: string): Promise<SofiaContextItem[]> {
    const featurePolicy = this.options.featurePolicy;
    if (!featurePolicy || !route.companyId) {
      return [];
    }
    // SEG-13: plano, licença e limites da empresa são assunto dela; no canal vai só a regra de conduta.
    if (!isStaffRoute(route)) return [channelPolicyContext(route)];

    try {
      const featureChecks = await Promise.allSettled(sofiaFeatureKeys.map((featureKey) =>
        featurePolicy.checkFeature({
          tenantId: route.tenantId,
          companyId: route.companyId!,
          featureKey,
          actorId: 'sofia-enterprise',
          actorRole: 'system',
          ...(requestId ? { requestId } : {}),
        })));
      const limits = await featurePolicy.getPlanLimits({
        tenantId: route.tenantId,
        companyId: route.companyId,
        actorId: 'sofia-enterprise',
        actorRole: 'system',
        ...(requestId ? { requestId } : {}),
      });
      const resolved = featureChecks
        .filter((result): result is PromiseFulfilledResult<FeatureCheckResult> => result.status === 'fulfilled')
        .map((result) => result.value);

      return [licensePolicyToContext(route, resolved, limits)];
    } catch {
      return [policyUnavailableContext(route)];
    }
  }

  private async logInbound(
    input: SofiaEnterpriseInput,
    route: SofiaChannelRoute,
    analysis?: SofiaMultimodalAnalysis,
  ): Promise<void> {
    const media = inboxMedia(input, analysis);
    await this.orchestrator.logConversation({
      tenantId: route.tenantId,
      ...(route.companyId ? { companyId: route.companyId } : {}),
      project: route.project,
      contactWaId: input.event.contactWaId ?? input.message.from,
      direction: 'in',
      messageId: input.message.messageId,
      messageType: input.message.type,
      provider: input.event.provider,
      status: 'received',
      rawEventHash: input.event.rawEventHash,
    });
    await this.actions?.syncInboxThread({
      route,
      messageId: input.message.messageId,
      contactWaId: input.event.contactWaId ?? input.message.from,
      ...(input.event.contactName ? { contactName: input.event.contactName } : {}),
      direction: 'in',
      body: normalizedText(input) || mediaFallbackText(input.message.type),
      messageType: input.message.type,
      ...(media ? { media } : {}),
    });
  }

  private async analyzeMessage(input: SofiaEnterpriseInput, route: SofiaChannelRoute): Promise<SofiaMultimodalAnalysis> {
    if (!this.multimodal) {
      return {
        text: normalizedText(input) || mediaFallbackText(input.message.type),
        modality: input.message.type === 'unknown' ? 'text' : input.message.type,
        provider: input.message.type === 'text' ? 'native-text' : 'multimodal-disabled',
        artifacts: {},
      };
    }

    try {
      return await this.multimodal.analyze(input, route);
    } catch {
      return {
        text: normalizedText(input) || mediaFallbackText(input.message.type),
        modality: input.message.type === 'unknown' ? 'text' : input.message.type,
        provider: 'multimodal-processing-failed',
        artifacts: {},
      };
    }
  }

  private async logMultimodalAnalysis(
    input: SofiaEnterpriseInput,
    route: SofiaChannelRoute,
    analysis: SofiaMultimodalAnalysis,
    latencyMs: number,
  ): Promise<void> {
    if (analysis.modality === 'text') return;
    // Áudio, imagem e documento recebidos com o arquivo em mãos e sem leitura na v1 recebem a
    // resposta "escreva em texto": é o comportamento esperado, não falha de análise, e não entra
    // na métrica de falhas. Download que falhou ou erro de processamento continua sendo falha.
    const realFailure = analysis.provider === 'media-unavailable' || analysis.provider.includes('failed');
    const textOnly = !realFailure && SOFIA_TEXT_ONLY_REPLIES[input.message.type] !== undefined;
    const failed = !textOnly && (realFailure
      || analysis.provider.includes('unavailable')
      || analysis.provider.includes('disabled'));
    await this.orchestrator.logConversation({
      tenantId: route.tenantId,
      ...(route.companyId ? { companyId: route.companyId } : {}),
      project: route.project,
      contactWaId: input.event.contactWaId ?? input.message.from,
      direction: 'analysis',
      messageId: `${input.message.messageId}:analysis`,
      messageType: analysis.modality,
      provider: analysis.provider,
      status: textOnly ? `${input.message.type}_text_only` : failed ? 'analysis_failed' : 'analyzed',
      latencyMs,
      rawEventHash: input.event.rawEventHash,
    });
  }

  private async buildActionContext(route: SofiaChannelRoute, intent: SofiaEnterpriseIntent, query: string, contactWaId: string | undefined): Promise<SofiaContextItem[]> {
    if (!this.actions || !query.trim()) {
      return [];
    }

    try {
      return await this.actions.collectContext({ route, intent, query, ...(contactWaId ? { contactWaId } : {}) });
    } catch {
      return [];
    }
  }

  private async generateReply(input: {
    route: SofiaChannelRoute;
    contactName?: string;
    text: string;
    intent: SofiaEnterpriseIntent;
    context: SofiaContextItem[];
    plan: SofiaEnterprisePlanStep[];
    history: Array<{ role: 'user' | 'assistant'; content: string }>;
  }): Promise<SofiaLlmGenerateResult> {
    const quotaRefusal = await this.consumeMessageQuota(input.route);
    if (quotaRefusal) return quotaRefusal;
    const result = await this.generateWithProvider(input);
    if (result.providerFailed) await this.refundMessageQuota(input.route);
    return result.reply;
  }

  private async generateWithProvider(input: {
    route: SofiaChannelRoute;
    contactName?: string;
    text: string;
    intent: SofiaEnterpriseIntent;
    context: SofiaContextItem[];
    plan: SofiaEnterprisePlanStep[];
    history: Array<{ role: 'user' | 'assistant'; content: string }>;
  }): Promise<{ reply: SofiaLlmGenerateResult; providerFailed: boolean }> {
    try {
      const llmInput: SofiaLlmGenerateInput = {
        tenantId: input.route.tenantId,
        ...(input.route.companyId ? { companyId: input.route.companyId } : {}),
        messages: [
          { role: 'system', content: buildSofiaSystemPrompt(input.route) },
          ...input.history,
          { role: 'user', content: buildSofiaUserPrompt(input) },
        ],
      };
      const tenantResult = await this.options.tenantLlmProvider?.generate(llmInput);
      const result = tenantResult?.provider !== 'disabled' && tenantResult?.text.trim()
        ? tenantResult
        : await this.llm.generate(llmInput);

      if (result.text && !isRepeatedAssistantReply(result.text, input.history)) {
        return { reply: result, providerFailed: false };
      }

      if (result.text) {
        const retryInput: SofiaLlmGenerateInput = {
          ...llmInput,
          messages: [
            ...llmInput.messages,
            {
              role: 'system',
              content: 'A resposta candidata ficou repetitiva em relacao ao historico. Responda novamente uma unica vez, sem saudacao, sem se apresentar e abordando diretamente a ultima mensagem do cliente. Nao invente dados.',
            },
          ],
        };
        const tenantRetry = await this.options.tenantLlmProvider?.generate(retryInput);
        const retry = tenantRetry?.provider !== 'disabled' && tenantRetry?.text.trim()
          ? tenantRetry
          : await this.llm.generate(retryInput);

        if (retry.text && !isRepeatedAssistantReply(retry.text, input.history)) {
          return { reply: retry, providerFailed: false };
        }

        // O modelo respondeu (repetido): houve custo, a mensagem conta.
        return {
          reply: { provider: 'disabled', text: nonRepeatingFallback(input.text) },
          providerFailed: false,
        };
      }
    } catch {
      return { reply: { provider: 'disabled', text: fallbackReply(input.intent, input.context.length > 0) }, providerFailed: true };
    }

    // Provedor sem texto (desligado ou vazio): a resposta pronta não gasta cota.
    return { reply: { provider: 'disabled', text: fallbackReply(input.intent, input.context.length > 0) }, providerFailed: true };
  }

  private async refundMessageQuota(route: SofiaChannelRoute): Promise<void> {
    if (!this.options.refundMessageQuota || !route.companyId) return;
    try {
      await this.options.refundMessageQuota({ tenantId: route.tenantId, companyId: route.companyId });
    } catch (error) {
      this.options.logger?.warn({
        tenantId: route.tenantId,
        companyId: route.companyId,
        errorName: error instanceof Error ? error.name : typeof error,
      }, 'sofia message quota refund failed');
    }
  }

  /**
   * Cota da Sofia (D18). Sem cota não chama o modelo: no app (web/aplicativo)
   * quem lê é o usuário da empresa e vê o motivo; nos canais do cliente final
   * (WhatsApp, API) a resposta é neutra e a conversa segue para um atendente.
   */
  private async consumeMessageQuota(route: SofiaChannelRoute): Promise<SofiaLlmGenerateResult | undefined> {
    if (!this.options.consumeMessageQuota) return undefined;
    if (!route.companyId) {
      // F0-D6c: rota sem empresa não tem de quem descontar; sem cota não há
      // modelo. Resposta neutra e a conversa segue para um atendente.
      this.options.logger?.warn({ tenantId: route.tenantId, routeId: route.id }, 'sofia route without company: no quota, no model');
      return { provider: 'disabled', text: NEUTRAL_QUOTA_REPLY };
    }
    try {
      await this.options.consumeMessageQuota({ tenantId: route.tenantId, companyId: route.companyId });
      return undefined;
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
      if (code !== 'PLAN_LIMIT_REACHED' && code !== 'BILLING_LICENSE_REQUIRED') throw error;
      this.options.logger?.warn({ code, tenantId: route.tenantId, companyId: route.companyId }, 'sofia message quota refused');
      const internal = route.provider === 'web_chat';
      // F0-G2 item 1 (DEC-65): sem licença nada sai pelo canal do cliente final, nem a
      // resposta neutra. A entrada já foi registrada; o erro (402) sobe para o gateway.
      if (code === 'BILLING_LICENSE_REQUIRED' && !internal) throw error;
      return {
        provider: 'disabled',
        text: internal && error instanceof Error
          ? error.message
          : NEUTRAL_QUOTA_REPLY,
      };
    }
  }

  private async createSalesFollowUp(
    route: SofiaChannelRoute,
    input: SofiaEnterpriseInput,
    intent: SofiaEnterpriseIntent,
    analyzedText: string,
    replyText: string,
  ): Promise<void> {
    if (intent !== 'sales' || !analyzedText.trim()) {
      return;
    }

    await this.actions?.createSalesFollowUpTask({
      route,
      messageId: input.message.messageId,
      contactWaId: input.event.contactWaId ?? input.message.from,
      ...(input.event.contactName ? { contactName: input.event.contactName } : {}),
      messageText: analyzedText,
      replyText,
    });
  }

  private async rememberConversation(
    route: SofiaChannelRoute,
    input: SofiaEnterpriseInput,
    replyText: string,
    analyzedText: string | undefined,
    intent: SofiaEnterpriseIntent,
    confidence: number,
    context: readonly SofiaContextItem[],
  ): Promise<void> {
    // SEG-13: a memória leva de quem é e o que o leitor precisa ver; sem essas marcas, nada é guardado.
    const marks = conversationMarks(route, isStaffRoute(route), context);
    if (!this.memory || !marks) {
      return;
    }

    const contact = input.event.contactWaId ?? input.message.from;
    const inboundText = redactSofiaLearningContent(analyzedText?.trim() || normalizedText(input));
    const safeReplyText = redactSofiaLearningContent(replyText);
    const domainModule = memoryModuleForIntent(intent);
    const baseMetadata = {
      origin: 'sofia-enterprise',
      provider: input.event.provider,
      channelKey: input.event.channelKey ?? input.event.phoneNumberId ?? 'unknown',
      messageId: input.message.messageId,
      intent,
      confidence,
      project: route.project,
      ...marks,
    };

    try {
      if (inboundText) {
        await this.memory.remember({
          tenantId: route.tenantId,
          ...(route.companyId ? { companyId: route.companyId } : {}),
          module: 'conversations',
          scope: 'conversation',
          content: `Cliente ${contact}: ${inboundText}`,
          metadata: {
            ...baseMetadata,
            direction: 'in',
            contactWaId: contact,
          },
          id: conversationMemoryId(input.event.provider, input.message.messageId, 'in'),
        });
      }

      await this.memory.remember({
        tenantId: route.tenantId,
        ...(route.companyId ? { companyId: route.companyId } : {}),
        module: 'conversations',
        scope: 'conversation',
        content: `Sofia: ${safeReplyText}`,
        metadata: {
          ...baseMetadata,
          direction: 'out',
        },
        id: conversationMemoryId(input.event.provider, input.message.messageId, 'out'),
      });

      if (inboundText) {
        await this.memory.remember({
          tenantId: route.tenantId,
          ...(route.companyId ? { companyId: route.companyId } : {}),
          module: domainModule,
          scope: route.companyId ? 'company' : 'tenant',
          content: buildLearningMemory({
            project: route.project,
            intent,
            contact,
            inboundText,
            replyText: safeReplyText,
          }),
          metadata: {
            ...baseMetadata,
            origin: 'sofia-learning-loop',
            domainModule,
          },
          sensitivity: 'confidential',
          id: conversationMemoryId(input.event.provider, input.message.messageId, 'learning'),
        });
      }
    } catch {
      return;
    }
  }

  private async handoff(
    input: SofiaEnterpriseInput,
    route: SofiaChannelRoute,
    reason: SofiaHandoffReason,
    intent: SofiaEnterpriseIntent,
    confidence: number,
    context: SofiaContextItem[],
    plan: SofiaEnterprisePlanStep[] | undefined = buildPlan(intent, context),
    analysis?: SofiaMultimodalAnalysis,
  ): Promise<SofiaEnterpriseDecision> {
    const messageText = analysis?.text || normalizedText(input);

    await this.orchestrator.enqueueHuman({
      tenantId: route.tenantId,
      ...(route.companyId ? { companyId: route.companyId } : {}),
      project: route.project,
      contactWaId: input.event.contactWaId ?? input.message.from,
      ...(input.event.contactName ? { contactName: input.event.contactName } : {}),
      messageId: input.message.messageId,
      // SEG-13: a fila é da equipe; o texto da conversa interna fica com a própria pessoa.
      ...(messageText && !isStaffRoute(route) ? { messageText } : {}),
      reason: reason === 'requested_human' ? 'manual_review'
        : reason === 'unsupported_media' ? 'manual_review'
          : reason === 'auto_reply_disabled' ? 'manual_review'
            : reason === 'license_denied' ? 'manual_review'
              : reason,
      intent,
      confidence,
    });
    await this.actions?.createHumanHandoffTask({
      route,
      messageId: input.message.messageId,
      contactWaId: input.event.contactWaId ?? input.message.from,
      ...(input.event.contactName ? { contactName: input.event.contactName } : {}),
      intent,
      reason,
      ...(messageText ? { messageText } : {}),
    });

    return {
      action: 'handoff',
      replyText: handoffReply(reason, input.event.contactName),
      route,
      intent,
      confidence,
      reason,
      context,
      plan,
      ...(analysis && Object.keys(analysis.artifacts).length > 0 ? { artifacts: analysis.artifacts } : {}),
      auditStatus: 'queued_human',
    };
  }
}

function inboxMedia(
  input: SofiaEnterpriseInput,
  analysis?: SofiaMultimodalAnalysis,
): {
  url?: string;
  mimeType?: string;
  filename?: string;
  caption?: string;
  voice?: boolean;
} | undefined {
  if (input.message.type === 'text') return undefined;

  const stored = analysis?.artifacts.inputMedia;
  const source = input.message.media;
  const media = {
    ...(stored?.signedUrl ? { url: stored.signedUrl } : source?.url ? { url: source.url } : {}),
    ...(stored?.mimeType ? { mimeType: stored.mimeType } : source?.mimeType ? { mimeType: source.mimeType } : {}),
    ...(stored?.filename ? { filename: stored.filename } : source?.filename ? { filename: source.filename } : {}),
    ...(source?.caption ? { caption: source.caption } : {}),
    ...(typeof source?.voice === 'boolean' ? { voice: source.voice } : {}),
  };

  return Object.keys(media).length > 0 ? media : undefined;
}

function isRepeatedAssistantReply(candidate: string, history: Array<{ role: 'user' | 'assistant'; content: string }>): boolean {
  const normalizedCandidate = normalizeReplyForComparison(candidate);
  if (!normalizedCandidate) return false;

  return history
    .filter((message) => message.role === 'assistant')
    .slice(-4)
    .some((message) => replySimilarity(normalizedCandidate, normalizeReplyForComparison(message.content)) >= 0.82);
}

function normalizeReplyForComparison(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function replySimilarity(left: string, right: string): number {
  if (!left || !right) return 0;
  if (left === right) return 1;

  const leftTokens = new Set(left.split(' '));
  const rightTokens = new Set(right.split(' '));
  const intersection = [...leftTokens].filter((token) => rightTokens.has(token)).length;
  return (2 * intersection) / (leftTokens.size + rightTokens.size);
}

function nonRepeatingFallback(latestCustomerText: string): string {
  const topic = latestCustomerText.replace(/\s+/g, ' ').trim().slice(0, 120);
  return topic
    ? `Vou direto ao que voce trouxe agora: ${topic}. Qual resultado voce quer alcancar com isso?`
    : 'Vou direto ao ponto. Qual resultado voce quer alcancar agora?';
}

function handoffReply(reason: SofiaHandoffReason, contactName?: string): string {
  const greeting = contactName?.trim() ? `Tudo bem, ${contactName.trim()}.` : 'Tudo bem.';
  if (reason === 'requested_human') {
    return `${greeting} Vou chamar uma pessoa da equipe DZ23 e já deixei nossa conversa registrada para você não precisar explicar tudo novamente.`;
  }
  if (reason === 'sensitive_intent') {
    return `${greeting} Para sua segurança, essa ação precisa de confirmação da equipe DZ23. Já encaminhei o contexto e seguimos com você por aqui.`;
  }
  if (reason === 'license_denied' || reason === 'auto_reply_disabled') {
    return `${greeting} Vou pedir para a equipe DZ23 continuar este atendimento por aqui e já deixei o contexto da conversa registrado.`;
  }
  return `${greeting} Quero confirmar esse ponto com cuidado. Vou envolver a equipe DZ23 mantendo todo o contexto desta conversa.`;
}

function normalizedText(input: SofiaEnterpriseInput): string {
  return input.message.text?.trim() ?? '';
}

function classifyIntent(text: string, type: string): SofiaEnterpriseIntent {
  const normalized = text.toLowerCase();

  if (!normalized) return type === 'document' ? 'document' : 'support';
  if (/\b(quero|preciso|gostaria|posso|pode|me passe|me transfira|chame)\b.{0,28}\b(humano|atendente|falar com algu[eé]m|uma pessoa|suporte humano)\b/u.test(normalized)
    || /\b(falar com (?:um |uma )?(?:humano|atendente|pessoa)|atendimento humano)\b/u.test(normalized)) return 'human_handoff';
  if (isSimpleTextGreeting(normalized)) return 'support';
  if (/\b(preco|preço|plano|comprar|assinar|vender|proposta|orcamento|orçamento)\b/u.test(normalized)) return 'sales';
  if (/\b(boleto|cobranca|cobrança|pagamento|fatura|invoice|inadimplente)\b/u.test(normalized)) return 'billing';
  if (/\b(agenda|marcar|remarcar|cancelar horario|horário|reuniao|reunião)\b/u.test(normalized)) return 'scheduling';
  if (/\b(contrato|assinatura|clausula|cláusula|documento)\b/u.test(normalized)) return 'contract';
  if (/\b(financeiro|receita|despesa|caixa|saldo)\b/u.test(normalized)) return 'finance';
  if (/\b(marketplace|modulo|modulos|m.dulo|m.dulos|feature|features|integracao|integracoes|integra..o|integra..es|automacao|automacoes|automa..o|automa..es|whatsapp|evolution|meta|agente|agentes|workspace|empresa|usuarios|usu.rios|estoque|ordem de servico|ordem de servi.o)\b/u.test(normalized)) return 'operations';
  if (/\b(ticket|erro|problema|bug|suporte)\b/u.test(normalized)) return 'support';

  return 'unknown';
}

function isSimpleTextGreeting(normalized: string): boolean {
  return /^(oi|ol[aá]|opa|bom dia|boa tarde|boa noite|tudo bem|hello|hi|hey)([!.?\s]*)$/u.test(normalized)
    || /\b(quem e voce|quem é voce|quem e você|quem é você|o que voce faz|o que você faz|como funciona|pode me ajudar|preciso de ajuda)\b/u.test(normalized);
}

function estimateConfidence(text: string, intent: SofiaEnterpriseIntent, type: string, provider = 'native-text'): number {
  if (intent === 'human_handoff') return 0.98;
  if (type !== 'text' && isMultimodalProviderUnavailable(provider)) return 0.58;
  if (type !== 'text') return text.length > 12 ? 0.78 : 0.55;
  if (intent === 'unknown') return text.length > 12 ? 0.62 : 0.45;
  return 0.82;
}

function shouldHandoff(text: string, intent: SofiaEnterpriseIntent, confidence: number, type: string, provider = 'native-text'): boolean {
  if (intent === 'human_handoff') return true;
  if (type !== 'text' && isMultimodalProviderUnavailable(provider)) return false;
  if (confidence < 0.5) return false;
  return /\b(processe|processe o|faça|faca|efetue)\s+(?:o\s+)?pagamento\b/iu.test(text)
    || /\b(cancele|cancelar agora|encerre)\s+(?:(?:a|minha|nossa)\s+)?assinatura\b/iu.test(text)
    || /\b(apague|exclua|remova definitivamente)\b/iu.test(text)
    || /\b(assine|aceite)\s+(?:o\s+)?contrato\b/iu.test(text);
}

function isMultimodalProviderUnavailable(provider: string): boolean {
  return provider.endsWith('unavailable');
}

function handoffReason(
  text: string,
  intent: SofiaEnterpriseIntent,
  confidence: number,
  type: string,
): 'requested_human' | 'low_confidence' | 'unsupported_media' | 'sensitive_intent' {
  if (intent === 'human_handoff') return 'requested_human';
  if (type !== 'text') return 'unsupported_media';
  if (intent === 'finance' || intent === 'contract' || /\b(juridico|jurídico|processar pagamento)\b/iu.test(text)) {
    return 'sensitive_intent';
  }
  if (confidence < 0.5) return 'low_confidence';
  return 'sensitive_intent';
}

function buildPlan(
  intent: SofiaEnterpriseIntent,
  context: SofiaContextItem[],
  hasWorkspaceContext = false,
  hasLicenseContext = false,
): SofiaEnterprisePlanStep[] {
  const plan: SofiaEnterprisePlanStep[] = [
    { tool: 'route_channel', reason: 'Resolver tenant, company e projeto a partir do canal recebido.' },
    { tool: 'log_conversation', reason: 'Registrar a mensagem recebida para auditoria e dedupe.' },
  ];

  if (hasLicenseContext) {
    plan.push({ tool: 'check_license', reason: 'Respeitar licenca, features e limites do plano antes de prometer ou executar modulos.' });
  }

  plan.push({ tool: 'search_memory', reason: context.length > 0 ? 'Usar RAG com contexto recuperado.' : 'Tentar recuperar contexto de memoria e documentos.' });

  if (hasWorkspaceContext) {
    plan.push({ tool: 'read_workspace_records', reason: 'Usar dados operacionais autorizados do workspace em modo somente leitura.' });
  }

  if (intent === 'sales') {
    plan.push({ tool: 'create_crm_task', reason: 'Registrar follow-up comercial para a equipe revisar sem executar venda automaticamente.' });
  }

  plan.push(
    { tool: intent === 'human_handoff' ? 'enqueue_human' : 'send_channel_reply', reason: intent === 'human_handoff' ? 'Cliente pediu humano.' : 'Responder no canal autorizado.' },
    { tool: 'remember_conversation', reason: 'Aprender com a conversa sem gravar segredos brutos.' },
  );

  return plan;
}

export const SOFIA_AUDIO_TEXT_ONLY_REPLY = 'Oi! Recebi seu áudio, mas por enquanto eu só consigo ler mensagens de texto. Pode me escrever o que você precisa? Assim eu te ajudo rapidinho.';
export const SOFIA_IMAGE_TEXT_ONLY_REPLY = 'Oi! Recebi sua imagem e ela ficou guardada aqui na conversa, mas por enquanto eu só consigo ler mensagens de texto. Pode me escrever o que aparece nela ou o que você precisa? Assim eu te ajudo rapidinho.';
export const SOFIA_DOCUMENT_TEXT_ONLY_REPLY = 'Oi! Recebi seu documento e ele ficou guardado aqui na conversa, mas por enquanto eu só consigo ler mensagens de texto. Pode me escrever o que está nele ou o que você precisa? Assim eu te ajudo rapidinho.';

const SOFIA_TEXT_ONLY_REPLIES: Partial<Record<string, string>> = {
  audio: SOFIA_AUDIO_TEXT_ONLY_REPLY,
  image: SOFIA_IMAGE_TEXT_ONLY_REPLY,
  document: SOFIA_DOCUMENT_TEXT_ONLY_REPLY,
};

function mediaFallbackText(type: string): string {
  if (type === 'audio') return 'Mensagem de audio recebida.';
  if (type === 'image') return 'Imagem recebida.';
  if (type === 'document') return 'Documento recebido.';
  return 'Mensagem recebida.';
}

function memoryModuleForIntent(intent: SofiaEnterpriseIntent): AiMemoryModule {
  if (intent === 'sales') return 'customers';
  if (intent === 'billing') return 'financial';
  if (intent === 'scheduling') return 'appointments';
  if (intent === 'contract') return 'contracts';
  if (intent === 'finance') return 'financial';
  if (intent === 'document') return 'documents';
  if (intent === 'operations') return 'support';
  if (intent === 'support' || intent === 'human_handoff') return 'support';
  return 'conversations';
}

function buildLearningMemory(input: {
  project: string;
  intent: SofiaEnterpriseIntent;
  contact: string;
  inboundText: string;
  replyText: string;
}): string {
  return [
    `Projeto: ${input.project}.`,
    `Intencao: ${input.intent}.`,
    `Contato: ${redactSofiaLearningContent(input.contact)}.`,
    `Cliente perguntou: ${input.inboundText.slice(0, 900)}`,
    `Sofia respondeu: ${input.replyText.slice(0, 900)}`,
  ].join(' ');
}

function redactSofiaLearningContent(content: string): string {
  return redactAiMemoryContent(content)
    .replace(/(senha|chave|segredo|token|secret|password|hash|authorization|cookie|api[_-]?key)\s*[:=]\s*\S+/giu, '$1=[redacted]')
    .replace(/Bearer\s+\S+/giu, 'Bearer [redacted]');
}

function featureCheckToContext(route: SofiaChannelRoute, result: FeatureCheckResult): SofiaContextItem {
  return {
    content: `License gate: feature=${result.featureKey}; allowed=${result.allowed}; status=${result.license.status}; plan=${result.license.planCode ?? 'none'}; reason=${result.reasonCode}.`,
    score: 0.96,
    source: {
      type: 'ai-memory',
      tenantId: route.tenantId,
      ...(route.companyId ? { companyId: route.companyId } : {}),
      module: 'support',
      scope: route.companyId ? 'company' : 'tenant',
      memoryDocumentId: `billing-feature:${result.featureKey}`,
    },
    metadata: {
      origin: 'billing-feature-policy',
      featureKey: result.featureKey,
      allowed: result.allowed,
      licenseStatus: result.license.status,
      reasonCode: result.reasonCode,
    },
  };
}

function licensePolicyToContext(
  route: SofiaChannelRoute,
  features: FeatureCheckResult[],
  limits: PlanLimitsResult,
): SofiaContextItem {
  const enabled = features
    .filter((feature) => feature.allowed)
    .map((feature) => feature.featureKey)
    .sort();
  const blocked = features
    .filter((feature) => !feature.allowed)
    .map((feature) => `${feature.featureKey}:${feature.reasonCode}`)
    .sort();

  return {
    content: [
      `Billing policy: licenseStatus=${limits.license.status}; plan=${limits.license.planCode ?? 'none'}; allowed=${limits.allowed}.`,
      `Enabled features: ${enabled.length ? enabled.join(', ') : 'none'}.`,
      `Blocked features: ${blocked.length ? blocked.join(', ') : 'none'}.`,
      `Plan limits: ${JSON.stringify(limits.limits)}.`,
      'Sofia must not offer, promise or execute blocked features; suggest upgrade or human review when needed.',
    ].join(' '),
    score: 0.94,
    source: {
      type: 'ai-memory',
      tenantId: route.tenantId,
      ...(route.companyId ? { companyId: route.companyId } : {}),
      module: 'support',
      scope: route.companyId ? 'company' : 'tenant',
      memoryDocumentId: 'billing-policy:effective',
    },
    metadata: {
      origin: 'billing-feature-policy',
      licenseStatus: limits.license.status,
      planCode: limits.license.planCode ?? 'none',
      enabledFeatures: enabled.join(','),
      blockedFeatures: blocked.join(','),
    },
  };
}

function channelPolicyContext(route: SofiaChannelRoute): SofiaContextItem {
  return {
    ...policyUnavailableContext(route),
    content: 'Do not offer, promise or execute paid modules, upgrades, automations or integrations without human review.',
    score: 0.94,
    metadata: { origin: 'billing-feature-policy', status: 'channel' },
  };
}

/** Quem mandou a mensagem; se o aviso trouxer um contato diferente do remetente, ninguém. */
function senderOf(input: SofiaEnterpriseInput): string | undefined {
  const contact = input.event.contactWaId;
  return !contact || contact === input.message.from ? input.message.from : undefined;
}

function policyUnavailableContext(route: SofiaChannelRoute): SofiaContextItem {
  return {
    content: 'Billing policy unavailable: do not promise paid modules, upgrades, automations, WhatsApp, remote support or AI capabilities without human review.',
    score: 0.98,
    source: {
      type: 'ai-memory',
      tenantId: route.tenantId,
      ...(route.companyId ? { companyId: route.companyId } : {}),
      module: 'support',
      scope: route.companyId ? 'company' : 'tenant',
      memoryDocumentId: 'billing-policy:unavailable',
    },
    metadata: {
      origin: 'billing-feature-policy',
      status: 'unavailable',
    },
  };
}

function fallbackReply(intent: SofiaEnterpriseIntent, hasContext: boolean): string {
  if (intent === 'sales') {
    return hasContext
      ? 'Perfeito. Pelo que encontrei no contexto da DZ23, posso te orientar sobre o melhor plano e proximos passos. Me diga se voce quer contratar agora ou comparar as opcoes.'
      : 'Perfeito. Posso te ajudar a escolher um plano da DZ23. Me diga o tamanho da sua operacao e quais modulos voce quer usar primeiro.';
  }

  if (intent === 'billing') {
    return 'Entendi. Posso te orientar sobre cobrancas e assinatura, mas qualquer acao financeira sensivel precisa de confirmacao segura no painel ou com a equipe.';
  }

  if (intent === 'scheduling') {
    return 'Certo. Posso te ajudar com agenda. Me diga data, horario desejado e o objetivo do compromisso.';
  }

  return 'Ola! Sou a Sofia da DZ23. Recebi sua mensagem e vou te ajudar por aqui. Me conte um pouco mais do que voce precisa resolver agora.';
}
