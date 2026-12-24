import { decideAccess } from '../access-control/access-policy.js';
import { accessDeniedMessage } from '../access-control/require-access.js';
import { AgentExecutionError } from './agent-execution.errors.js';

import type { EffectiveAccess } from '../access-control/access.types.js';
import type { AgentToolService } from './agent-tool.service.js';
import type { AgentToolOperation, AgentToolOrigin } from './agent-tool.types.js';

/**
 * F7-C5 (REQ-F7-024 e 065): a porta única por onde a Sofia, o conector e a tela PROPÕEM uma ação. Propor nunca executa: devolve a
 * operação pendente com a prévia. Quem aprova é uma pessoa, com a sessão dela, em `AgentToolService.approve`.
 *
 * Pedido vindo de uma conversa de canal, do conector ou de um aplicativo só alcança oportunidade, orçamento e lembrete (R-F7-64), e na
 * conversa o contato é sempre o dela: o id vem do servidor, nunca do texto.
 */
export type ProposeActionPrincipal = {
  tenantId: string;
  companyId: string;
  actorId: string;
  /** O acesso da pessoa, lido agora. */
  access: EffectiveAccess;
  authKind: string;
  agentId: string;
  /** Conversa de canal de onde veio o pedido, posta pelo servidor. */
  conversationId?: string;
  requestId: string;
  idempotencyKey: string;
};
export type ProposeActionInput = { actionKey: string; input: unknown; channel: AgentToolOrigin['channel']; principal: ProposeActionPrincipal };
export type ProposedAction =
  | { tipo: 'operacao'; operacao: AgentToolOperation }
  /** Ação que só a pessoa faz: o link da tela e os dados preparados, que nunca vão no endereço. */
  | { tipo: 'tela'; link: string; dados: Record<string, unknown>; motivo: string };

/** O que a Sofia e o conector não fazem. Não são ferramentas: não há o que aprovar, só a tela onde a pessoa faz. */
export const SCREEN_ONLY_ACTIONS: Readonly<Record<string, string>> = Object.freeze({
  'payments.pay': '/dashboard/pagamentos',
  'payments.transfer': '/dashboard/bancos',
  'fiscal.issue': '/dashboard/fiscal',
  'fiscal.cancel': '/dashboard/fiscal',
  'access.change': '/dashboard/configuracoes/usuarios-e-perfis',
  'records.delete': '/dashboard/contatos',
});

export class ProposeActionService {
  constructor(private readonly tools: AgentToolService) {}

  async proposeAction({ actionKey, input, channel, principal }: ProposeActionInput): Promise<ProposedAction> {
    this.assertAccess(principal, { resource: 'sofia', action: 'create' });
    const link = Object.hasOwn(SCREEN_ONLY_ACTIONS, actionKey) ? SCREEN_ONLY_ACTIONS[actionKey] : undefined;
    if (link) return { tipo: 'tela', link, dados: plainData(input), motivo: 'Esta ação é feita por uma pessoa, na tela. Os dados já estão preparados.' };

    if (!this.tools.proposes(actionKey)) throw new AgentExecutionError('AGENT_TOOL_UNKNOWN', 'Esta ação não existe.', 404);
    this.assertAccess(principal, this.tools.accessTargetFor(actionKey));
    const { tenantId, companyId, agentId, actorId, requestId, idempotencyKey, access, authKind, conversationId } = principal;
    const asked = plainData(input);
    if (conversationId && asked.conversationId !== undefined && asked.conversationId !== conversationId) {
      throw new AgentExecutionError('ACTION_CONTACT_MISMATCH', 'A ação só vale para a conversa de onde ela saiu.', 409);
    }
    const operacao = await this.tools.request({
      tenantId, companyId, agentId, actorId, requestId, idempotencyKey, access, toolName: actionKey, payload: conversationId ? { ...asked, conversationId } : input,
      origin: { channel, authKind, ...(conversationId ? { conversationId } : {}) },
    });
    return { tipo: 'operacao', operacao };
  }

  private assertAccess(principal: ProposeActionPrincipal, target: Parameters<typeof decideAccess>[2]): void {
    const decision = decideAccess(principal.actorId, principal.access, target);
    if (!decision.allowed) throw new AgentExecutionError(decision.code, accessDeniedMessage(decision.code, target), 403);
  }
}

const plainData = (input: unknown): Record<string, unknown> => (input !== null && typeof input === 'object' && !Array.isArray(input) ? { ...input } : {});