/**
 * F7-FIX-K4G: as rotas que fazem algo fora do DZ23, e o que impede de fazer duas vezes. Uma ação pode cair no meio, ou terminar depois de alguém já ter
 * respondido por ela. Dentro do DZ23 a gravação é desfeita (`database/record-guard.ts`); lá fora não há como desfazer. Por isso só vale um dos dois:
 *
 *   fila    a rota só grava, na mesma transação do efeito, o que outro trabalho envia depois. Desfeita a gravação, nada sai.
 *   chave   a rota grava antes um registro com um código fixo e manda esse código. Quem recebe reconhece a repetição, em TODOS os provedores ligados.
 *
 * `nenhuma`: não tem um dos dois, ou só parte dos provedores tem. A função não pode ser ligada para uma IA: `cardProblems` reprova a ficha, e o catálogo não
 * sobe. Na dúvida é `nenhuma`, também para a consulta que ninguém garantiu ser de graça. Mudar de classe exige mudar a rota primeiro, com a prova aqui.
 * Rota fora da tabela não fala com ninguém: se tentar, a porta recusa (`security/leaving-port.ts`).
 */
import type { OutsideGuarantee } from '../database/record-guard.js';
import type { FunctionCard } from './types.js';

export interface ExternalEffect { /** Quem recebe, e o quê. */ to: string; guarantee: OutsideGuarantee; /** Onde está a garantia, ou o que falta. */ why: string }

const NOTE = 'o emissor da nota e a SEFAZ ou a prefeitura';
const ISSUE: ExternalEffect = { to: `${NOTE}: a emissão`, guarantee: 'chave', why: 'a nota é gravada como "enviando" antes do envio (issuance.service.ts, insertReservation), e a referência fixa vai em todos os emissores; DC-e, NFCom e NFGás pela Focus são recusadas para as IAs até haver prova (UNPROVEN_REPEAT)' };
const FOCUS: ExternalEffect = { to: `${NOTE}: um evento da nota`, guarantee: 'nenhuma', why: 'um dos emissores não recebe a chave do evento, e poderia registrar outro' };
const EVENT_QUEUE = (what: string): ExternalEffect => ({ to: `${NOTE}: ${what}`, guarantee: 'fila', why: 'a ação só grava o pedido em outside_sends, na transação da nota (fiscal/events/event-sends.ts); a rotina eventos-de-nota manda, um por vez, e pergunta antes de repetir (f7-fila-eventos-nota.integration.test.ts); pela Focus é recusada para as IAs (assertEventRepeatable)' });
const PROVIDER = 'o provedor da cobrança';
const NOT_ALL: ExternalEffect = { to: `${PROVIDER}: criar ou trocar a cobrança`, guarantee: 'nenhuma', why: 'Pix e cartão recebem a chave; o parceiro de cobrança não' };
const CANCEL: ExternalEffect = { to: `${PROVIDER}: o cancelamento`, guarantee: 'nenhuma', why: 'chama antes de registrar, sem chave de repetição' };
const CHARGE_QUEUE = (what: string): ExternalEffect => ({ to: `${PROVIDER}: ${what}`, guarantee: 'fila', why: 'a ação só grava o pedido em outside_sends, na transação da cobrança (charges.service.ts, queue); a rotina envios-para-fora manda, um por vez (f7-fila-cobranca.integration.test.ts)' });
const LOOK = (to: string): ExternalEffect => ({ to, guarantee: 'nenhuma', why: 'só consulta, mas sem registro anterior nem prova de que repetir não tem custo' });
const DIRECT = (to: string): ExternalEffect => ({ to, guarantee: 'nenhuma', why: 'chama direto e registra depois, sem uma chave que todos os provedores reconheçam' });

export const EXTERNAL_EFFECTS: Readonly<Record<string, ExternalEffect>> = {
  // Notas
  'POST /api/fiscal/v2/documents': ISSUE,
  'POST /api/fiscal/v2/documents/:id/retry': ISSUE,
  'POST /api/fiscal/v2/documents/:id/returns': ISSUE,
  'POST /api/fiscal/v2/documents/:id/complementary': ISSUE,
  'POST /api/fiscal/v2/received/:id/returns': ISSUE,
  'POST /api/sales/:saleId/fiscal-documents': ISSUE,
  'POST /api/pos/sales/:id/fiscal-documents': ISSUE,
  'POST /api/recurring-contracts/:id/cycles/:cycleId/fiscal-documents': ISSUE,
  'POST /api/inbox/v2/conversations/:id/actions/invoice': ISSUE,
  'POST /api/fiscal/v2/documents/:id/cancel': EVENT_QUEUE('o cancelamento'),
  'POST /api/fiscal/v2/documents/:id/correction-letters': EVENT_QUEUE('a carta de correção'),
  'POST /api/fiscal/v2/documents/:id/mdfe/close': FOCUS,
  'POST /api/fiscal/v2/documents/:id/mdfe/drivers': FOCUS,
  'POST /api/fiscal/v2/documents/:id/mdfe/documents': FOCUS,
  'POST /api/fiscal/v2/documents/:id/delivery-proof': FOCUS,
  'POST /api/fiscal/v2/documents/:id/delivery-proof/cancel': FOCUS,
  'POST /api/fiscal/v2/number-voids': EVENT_QUEUE('a inutilização de números'),
  'POST /api/fiscal/v2/received/:id/manifestation': EVENT_QUEUE('a manifestação da nota recebida'),
  'POST /api/fiscal/v2/documents/:id/deliveries': DIRECT('o cliente ou o contador: um e-mail com a nota'),
  'POST /api/fiscal/v2/documents/:id/refresh': LOOK('o emissor da nota'),
  'POST /api/fiscal/v2/received/capture': LOOK('o emissor da nota e a SEFAZ'),
  // Cobrança, pagamento e banco
  'POST /api/finance/installments/:id/charges': CHARGE_QUEUE('uma cobrança nova'),
  'POST /api/finance/charges/:id/reissue': CHARGE_QUEUE('trocar a cobrança por outra'),
  'POST /api/finance/charges/:id/refresh': CHARGE_QUEUE('a pergunta sobre a situação'),
  'POST /api/inbox/v2/conversations/:id/actions/charge': CHARGE_QUEUE('uma cobrança nova'),
  'POST /api/finance/charges/:id/cancel': CHARGE_QUEUE('o cancelamento'),
  'POST /api/finance/installments/cancel': CANCEL,
  'POST /api/sales/contracts/:id/pix-mandate': DIRECT('o banco: uma autorização de Pix automático'),
  'POST /api/finance/pix-mandates/:id/cancel': DIRECT('o banco: o cancelamento da autorização'),
  'POST /api/finance/payment-batches/:id/send': DIRECT('o banco: os pagamentos do lote'),
  'POST /api/finance/payment-batches/:id/items/:line/cancel-scheduled': DIRECT('o banco: o cancelamento de um pagamento'),
  'POST /api/finance/pix/webhook': DIRECT('o banco: o endereço dos avisos'),
  'POST /api/finance/bank-connections': DIRECT('o serviço que lê os bancos: um pedido de conexão'),
  'POST /api/finance/bank-connections/callback': DIRECT('o serviço que lê os bancos: a conclusão da conexão'),
  'DELETE /api/finance/bank-connections/:id': DIRECT('o serviço que lê os bancos: o fim da conexão'),
  'POST /api/finance/bank-connections/:id/sync': LOOK('o serviço que lê os bancos'),
  'POST /api/finance/dda/sync': LOOK('o banco'),
  'POST /api/parties/:id/credit-checks': DIRECT('o serviço de crédito: uma consulta paga'),
  // Mensagens
  'POST /api/inbox/conversations/:id/messages': { to: 'o contato da conversa: uma mensagem', guarantee: 'fila', why: 'a mensagem e a linha de envio (inbox_channel_outbox) são gravadas na mesma transação' },
  'POST /api/inbox/conversations/:id/messages/:messageId/resend': { to: 'o contato da conversa: a mensagem outra vez', guarantee: 'fila', why: 'mesma fila, e o banco aceita um reenvio por mensagem' },
  'POST /api/whatsapp/test-message': { to: 'o número informado: uma mensagem de teste', guarantee: 'fila', why: 'usa a mesma fila das mensagens do atendimento' },
  'POST /api/sales/documents/:id/send-email': DIRECT('o cliente: um e-mail com a proposta'),
  'POST /api/integration-connections/:providerId/emails': DIRECT('o destinatário: um e-mail'),
  'POST /api/integration-connections/:providerId/test': LOOK('o serviço conectado'),
  'POST /api/whatsapp/evolution/connect': DIRECT('o servidor do WhatsApp: a ligação do número'),
  'POST /api/whatsapp/evolution/disconnect': DIRECT('o servidor do WhatsApp: o desligamento do número'),
  'POST /api/messaging/templates/sync': LOOK('o WhatsApp'),
  // Lojas, webhooks e IA
  'POST /api/marketplaces/orders/:id/retry': { to: 'a loja: uma nova leitura do pedido', guarantee: 'fila', why: 'só devolve o pedido à fila (marketplace_orders), numa transação' },
  'POST /api/developer/webhooks/deliveries/:id/resend': { to: 'o sistema do cliente: o mesmo aviso', guarantee: 'fila', why: 'só devolve a entrega à fila (webhook_deliveries), com o mesmo número de evento' },
  'POST /api/developer/webhooks/:id/test': DIRECT('o sistema do cliente: um aviso de teste'),
  'POST /api/knowledge/:id/train': DIRECT('os servidores de busca da IA: o texto do artigo'),
  'POST /api/agent-tool-operations/:operationId/approve': NOT_ALL,
};

export const outsideGuarantee = (route: string): OutsideGuarantee | undefined => (Object.hasOwn(EXTERNAL_EFFECTS, route) ? EXTERNAL_EFFECTS[route]!.guarantee : undefined);

/** O que a ficha diz sobre sair do DZ23 bate com a tabela, e a rota tem garantia? */
export function outsideProblem({ route, sendsOut }: Pick<FunctionCard, 'route' | 'sendsOut'>): string | undefined {
  const effect = Object.hasOwn(EXTERNAL_EFFECTS, route) ? EXTERNAL_EFFECTS[route] : undefined;
  if (!effect) return sendsOut === undefined ? undefined : 'diz que algo sai do DZ23 (sendsOut), mas a rota não está em external-effects.ts com a garantia de não fazer duas vezes.';
  if (effect.guarantee === 'nenhuma') return `não pode ser ligada: ${effect.to}, sem garantia de não fazer duas vezes (${effect.why}).`;
  return sendsOut === undefined ? `a rota fala com ${effect.to}: diga em sendsOut.` : undefined;
}
