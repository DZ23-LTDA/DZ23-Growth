import { createHash } from 'node:crypto';
import type { InboxScope } from '../inbox/index.js';

export type InboxIntelligenceDecision = {
  intent: 'support' | 'sales' | 'finance' | 'fiscal' | 'operations' | 'human_handoff' | 'unknown';
  urgency: 'low' | 'normal' | 'high' | 'critical';
  sentiment: 'negative' | 'neutral' | 'positive';
  summary: string;
  suggestedReply: string;
  action: 'suggest' | 'handoff';
  approvalRequired: boolean;
  reasonCode: string;
  contextReferences: Array<{ domain: string; recordId: string; label: string }>;
  contextStatus: 'available' | 'unavailable';
};

type TenantSearch = { search(scope: InboxScope, query: string, domains: readonly string[]): Promise<Array<{ domain: string; recordId: string; label: string }>> };
type Audit = { record(event: { scope: InboxScope; conversationId: string; actorId: string; action: string; reasonCode: string; inputHash: string; contextCount: number }): Promise<void> };
type Logger = { info?(data: Record<string, unknown>, message: string): void };

export class InboxIntelligenceService {
  constructor(private readonly search: TenantSearch, private readonly audit: Audit, private readonly logger?: Logger) {}

  async analyze(input: { scope: InboxScope; conversationId: string; actorId: string; text: string }): Promise<InboxIntelligenceDecision> {
    if (!input.scope.tenantId || !input.scope.companyId) throw new Error('INBOX_INTELLIGENCE_SCOPE_REQUIRED');
    const text = input.text.trim();
    if (!text) throw new Error('INBOX_INTELLIGENCE_TEXT_REQUIRED');
    const normalized = text.toLocaleLowerCase('pt-BR');
    const intent = classify(normalized);
    const urgency = classifyUrgency(normalized);
    const sentiment = classifySentiment(normalized);
    const sensitive = /\b(pagar|pague|transferir|transfira|estornar|estorne|cancel(?:ar|e) (?:a )?nota|emitir|emita|excluir|exclua|apagar|apague|assinar|assine)\b/u.test(normalized);
    const human = intent === 'human_handoff' || urgency === 'critical';
    const domains = domainsFor(intent);
    let contextReferences: Array<{ domain: string; recordId: string; label: string }> = [];
    let contextStatus: InboxIntelligenceDecision['contextStatus'] = 'available';
    try {
      contextReferences = domains.length ? await this.search.search(input.scope, text.slice(0, 500), domains) : [];
    } catch {
      contextStatus = 'unavailable';
    }
    const decision: InboxIntelligenceDecision = {
      intent, urgency, sentiment, summary: summarize(text),
      suggestedReply: human ? 'Vou encaminhar sua solicitação para uma pessoa da equipe com o contexto registrado.' : suggestion(intent),
      action: human ? 'handoff' : 'suggest', approvalRequired: sensitive,
      reasonCode: human ? 'SOFIA_INBOX_HUMAN_HANDOFF' : sensitive ? 'SOFIA_INBOX_APPROVAL_REQUIRED' : 'SOFIA_INBOX_SUGGESTION_ONLY',
      contextReferences: contextReferences.slice(0, 10),
      contextStatus,
    };
    const inputHash = createHash('sha256').update(text).digest('hex');
    await this.audit.record({ scope: input.scope, conversationId: input.conversationId, actorId: input.actorId,
      action: decision.action, reasonCode: decision.reasonCode, inputHash, contextCount: decision.contextReferences.length });
    this.logger?.info?.({ event: 'sofia_inbox_decision', conversationId: input.conversationId, inputHash,
      intent, urgency, sentiment, action: decision.action, approvalRequired: decision.approvalRequired,
      contextCount: decision.contextReferences.length, contextStatus }, 'Sofia Inbox decision recorded');
    return decision;
  }
}

function classify(text: string): InboxIntelligenceDecision['intent'] {
  if (/\b(humano|atendente|pessoa da equipe)\b/u.test(text)) return 'human_handoff';
  if (/\b(nota fiscal|nf-e|nfs-e|imposto|fiscal)\b/u.test(text)) return 'fiscal';
  if (/\b(pagamento|boleto|pix|cobrança|financeir)\b/u.test(text)) return 'finance';
  if (/\b(comprar|preço|orçamento|venda)\b/u.test(text)) return 'sales';
  if (/\b(pedido|agenda|estoque|entrega|operação)\b/u.test(text)) return 'operations';
  if (/\b(ajuda|erro|problema|suporte)\b/u.test(text)) return 'support';
  return 'unknown';
}
function classifyUrgency(text: string): InboxIntelligenceDecision['urgency'] {
  if (/\b(emergência|risco de vida|socorro|fraude agora)\b/u.test(text)) return 'critical';
  if (/\b(urgente|imediato|hoje|bloqueado)\b/u.test(text)) return 'high';
  if (/\b(quando puder|sem pressa)\b/u.test(text)) return 'low';
  return 'normal';
}
function classifySentiment(text: string): InboxIntelligenceDecision['sentiment'] {
  if (/\b(obrigad[oa]|excelente|ótimo|satisfeit[oa])\b/u.test(text)) return 'positive';
  if (/\b(péssimo|raiva|insatisfeit[oa]|absurdo|problema)\b/u.test(text)) return 'negative';
  return 'neutral';
}
function domainsFor(intent: InboxIntelligenceDecision['intent']) { return intent === 'unknown' || intent === 'human_handoff' ? [] : [intent]; }
function summarize(text: string) { return text.length <= 240 ? text : `${text.slice(0, 237)}...`; }
/** O texto vai para o cliente: diz o assunto em palavras, nunca o código. */
const SUBJECT: Partial<Record<InboxIntelligenceDecision['intent'], string>> = {
  support: 'o seu problema', sales: 'o seu orçamento', finance: 'o seu pagamento', fiscal: 'a sua nota fiscal', operations: 'o seu pedido',
};
function suggestion(intent: InboxIntelligenceDecision['intent']) {
  const subject = SUBJECT[intent];
  return subject ? `Vou conferir ${subject} e já volto com a resposta.` : 'Pode detalhar um pouco mais o que você precisa?';
}
