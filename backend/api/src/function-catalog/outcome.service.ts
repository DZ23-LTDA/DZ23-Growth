/**
 * F7-K4 (REQ-F7-058 e 076; adendo da DEC-70, §6.1): em que pé está o pedido de uma conexão, e o que se descobre dele depois.
 *
 * Resultado desconhecido fica `incerto` e só é CONSULTADO: primeiro o que o limite da conexão gravou, depois a rota de `outcome` da ficha.
 * Nada aqui executa de novo.
 */
import { maskPersonalDocuments } from '../audit-trail/redact.js';
import { maskForProvider } from '../ai/safety/provider-data-policy.js';
import { isRecord } from './json-schema.js';

import type { FunctionCard } from './types.js';
import type { ConnectionOperation, OperationOutput, OperationPreview } from './connection-operation.repository.js';

const ERRORS = {
  OPERATION_NOT_FOUND: [404, 'Registro não encontrado.'],
  OPERATION_FUNCTION_UNKNOWN: [404, 'Esta função não existe.'],
  OPERATION_NOT_ACTION: [409, 'Consulta não precisa de confirmação: use a consulta direto.'],
  OPERATION_CONNECTION_REFUSED: [403, 'Esta conexão não pode usar esta função.'],
  OPERATION_ACCESS_DENIED: [403, 'O seu perfil não alcança isto nesta empresa.'],
  OPERATION_INPUT_INVALID: [400, 'Os dados enviados não servem para esta função.'],
  OPERATION_KEY_INVALID: [400, 'Envie uma chave de repetição de 8 a 128 caracteres: letras, números, ponto, hífen ou sublinhado.'],
  OPERATION_KEY_REUSED: [409, 'Esta chave já foi usada com outro pedido. Para um pedido novo, use outra chave.'],
  OPERATION_PREVIEW_REFUSED: [409, 'Não foi possível montar a prévia.'],
  OPERATION_TOO_MANY_PENDING: [429, 'Há pedidos demais esperando confirmação nesta conexão. Confirme ou cancele os que já existem, ou espere 10 minutos.'],
  OPERATION_CONFIRMATION_MISMATCH: [409, 'O resumo, o valor ou o código não são os da prévia. Nada foi feito. Mostre a prévia de novo e confirme com o texto exato dela.'],
  OPERATION_SAME_REQUEST: [409, 'Preparar e confirmar não podem ir no mesmo envio. Mostre a prévia para a pessoa e confirme depois.'],
  OPERATION_SESSION_NOT_RECENT: [403, 'Por segurança, entre de novo no DZ23 para confirmar esta ação.'],
  OPERATION_NOT_IN_DOUBT: [409, 'Este pedido já tem resultado, ou ainda está em andamento. Não há o que resolver.'],
  OPERATION_STILL_RUNNING: [409, 'A ação ainda pode estar rodando. Espere alguns minutos e confira de novo antes de dizer que não aconteceu.'],
  OPERATION_EFFECT_RECORDED: [409, 'O DZ23 já gravou esta ação, então "não aconteceu" não vale. Abra a tela, confira o que foi gravado e responda que aconteceu. Se não era para ter feito, desfaça por lá.'],
  OPERATION_UNAVAILABLE: [503, 'Não foi possível conferir o pedido agora. Tente de novo em instantes.'],
} as const satisfies Record<string, readonly [number, string]>;
export type OperationErrorCode = keyof typeof ERRORS;

export class OperationError extends Error {
  readonly statusCode: number;
  readonly expose = true;
  readonly details: Record<string, unknown>;

  constructor(readonly code: OperationErrorCode, detail: { message?: string | undefined; statusCode?: number; details?: Record<string, unknown>; cause?: unknown } = {}) {
    super(detail.message ?? ERRORS[code][1], detail.cause === undefined ? undefined : { cause: detail.cause });
    this.name = 'OperationError';
    this.statusCode = detail.statusCode ?? ERRORS[code][0];
    this.details = detail.details ?? {};
  }
}

export type OperationSituation = 'aguardando' | 'precisa_toque' | 'em_andamento' | 'concluida' | 'falhou' | 'incerto' | 'cancelado' | 'expirado' | 'mudou';

/** O que a IA e a tela recebem. */
export interface OperationView {
  pedido: string;
  situacao: OperationSituation;
  funcao: string;
  titulo: string;
  resumo: string;
  valorCents: number | null;
  efeitos: string[];
  destinatarios: string[];
  desfaz: boolean;
  comoDesfazer: string | null;
  previewHash: string;
  validoAte: string;
  mensagem: string;
  /** Só em `precisa_toque`: a pessoa abre no DZ23, com a sessão dela. Sem código nem dado pessoal. */
  link?: string;
  resultado?: { status: number | null; dados: unknown; textoDeFora: boolean };
  /** Só na tela, quando este pedido espera por ser igual a outro sem resultado: o número do outro, para a pessoa resolver antes. */
  pedidoEmDuvida?: string;
  /** Só em `mudou`. */
  mudancas?: string[];
  novoPedido?: OperationView;
}

/** O que só a tela mostra (F7-FIX-K4F). A conexão não recebe nada disto. */
export interface OperationScreenView extends OperationView {
  /** O nome da conexão que pediu. */
  conexao: string;
  /** Quando a ação começou. */
  quando: string | null;
  /** Só no pedido sem resultado: onde olhar antes de responder. */
  conferir: { /** Quem está fora do DZ23 e pode ter recebido. */ deFora: string | null; /** O endereço da tela do DZ23. */ tela: string | null } | null;
  /** Até esta hora a ação ainda pode estar rodando, e "não aconteceu" não é aceito. */
  naoAconteceuApos: string | null;
  /** O DZ23 já gravou a ação, e a hora. No pedido sem resultado, só "aconteceu" é aceito. */
  efeitoGravadoEm: string | null;
  /** A pessoa que conferiu por fora e respondeu. O motivo está em `mensagem`. */
  conferencia: { quando: string; quem: string; aconteceu: boolean } | null;
}

const MESSAGES: Readonly<Record<OperationSituation, string>> = {
  aguardando: 'Mostre a prévia para a pessoa. Só confirme se ela concordar.',
  precisa_toque: 'Esta ação só termina com o toque da pessoa no DZ23. Envie o link para ela.',
  em_andamento: 'A ação está em andamento. Consulte de novo em instantes. Não peça outra vez.',
  concluida: 'Feito.',
  falhou: 'Não foi feito.',
  incerto: 'Não dá para saber se aconteceu. Confira no DZ23 antes de pedir de novo: repetir pode fazer duas vezes.',
  cancelado: 'O pedido foi cancelado. Nada foi feito.',
  expirado: 'O pedido passou de 10 minutos sem confirmação. Nada foi feito. Prepare de novo.',
  mudou: 'O registro mudou depois da prévia. Nada foi feito. Mostre a nova prévia para a pessoa.',
};

function situationOf(operation: ConnectionOperation): OperationSituation {
  switch (operation.status) {
    case 'pending_approval': return operation.expired ? 'expirado' : operation.needsScreen ? 'precisa_toque' : 'aguardando';
    case 'running': return operation.abandoned ? 'incerto' : 'em_andamento';
    case 'completed': return 'concluida';
    case 'failed': return 'falhou';
    case 'uncertain': return 'incerto';
    case 'expired': return 'expirado';
    default: return 'cancelado';
  }
}

/** Desistir é sempre livre, e saber em que pé está também. O que o pedido dizia, só para quem ainda alcança o registro. */
const HIDDEN: Pick<OperationView, 'resumo' | 'valorCents' | 'efeitos' | 'destinatarios' | 'comoDesfazer'> = { resumo: 'O seu perfil não mostra mais o conteúdo deste pedido.', valorCents: null, efeitos: [], destinatarios: [], comoDesfazer: null };

const EMAIL = /[^\s<>"'“”(),;:]+@[^\s<>"'“”(),;:]+\.[\p{L}\d-]{2,}/gu;
/** O telefone sem o DDD, que a máscara geral não pega: "98765-4321". */
const LOCAL_PHONE = /(?<![\d.-])9?\d{4}[- ]\d{4}(?![\d-])/gu;

/** F7-FIX-K4G: a pessoa escreve o motivo para a empresa, e a IA também o lê: documento, telefone, e-mail, conta e segredo não chegam a ela. */
export const reasonForConnection = (text: string): string => maskPersonalDocuments(maskForProvider(text).text.replace(EMAIL, '[e-mail ocultado]')).replace(LOCAL_PHONE, '[telefone ocultado]');

/** `person`: quem lê é uma pessoa na tela do DZ23. Sem isto, o texto que outra pessoa escreveu sai mascarado. */
export function viewOf(operation: ConnectionOperation, card: Pick<FunctionCard, 'title'> | undefined, links: { base: string; touchMessage?: string | undefined; hidden?: boolean; person?: boolean }): OperationView {
  const { preview, output } = operation;
  const situacao = situationOf(operation);
  const said = output?.message && output.byPerson && !links.person ? reasonForConnection(output.message) : output?.message;
  const detail = situacao === 'precisa_toque' ? links.touchMessage : said ?? output?.notice ?? undefined;
  const view: OperationView = {
    pedido: operation.id, situacao, funcao: operation.functionKey, titulo: card?.title ?? operation.functionKey, resumo: preview.summary, valorCents: preview.amountCents, efeitos: preview.effects,
    destinatarios: preview.recipients, desfaz: preview.reversible, comoDesfazer: preview.undoNote, previewHash: operation.previewHash, validoAte: operation.expiresAt.toISOString(),
    mensagem: [MESSAGES[situacao], detail].filter(Boolean).join(' '),
  };
  if (links.hidden) return { ...view, ...HIDDEN, mensagem: MESSAGES[situacao] };
  if (situacao === 'precisa_toque') view.link = `${links.base.replace(/\/+$/u, '')}/confirmar/${operation.id}`;
  if ((output || operation.purged) && (situacao === 'concluida' || situacao === 'falhou' || situacao === 'incerto')) view.resultado = { status: output?.status ?? null, dados: output?.data ?? null, textoDeFora: output?.foreignText ?? false };
  return view;
}

const reais = (cents: number | null): string => (cents === null ? 'sem valor' : (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\s/gu, ' '));

/** O que mudou entre a prévia que a pessoa leu e a de agora, em frases. */
export function changesBetween(old: OperationPreview, now: OperationPreview): string[] {
  const changes: string[] = [];
  if (old.amountCents !== now.amountCents) changes.push(`O valor era ${reais(old.amountCents)} e agora é ${reais(now.amountCents)}.`);
  if (old.summary !== now.summary) changes.push(`O resumo agora é: ${now.summary}`);
  if (old.recipients.join() !== now.recipients.join()) changes.push('O destinatário mudou.');
  if (old.effects.join('\n') !== now.effects.join('\n') || old.reversible !== now.reversible || old.undoNote !== now.undoNote) changes.push('O que a ação faz mudou.');
  return changes.length > 0 ? changes : ['O registro foi alterado depois da prévia.'];
}

/** A frase da tela numa recusa, sem repetir o corpo inteiro. */
export function messageIn(data: unknown): string | null {
  const error = isRecord(data) && isRecord(data.error) ? data.error : isRecord(data) ? data : {};
  return typeof error.message === 'string' && error.message.trim() !== '' ? error.message.slice(0, 500) : null;
}

export const emptyOutput = (message: string | null, over: Partial<OperationOutput> = {}): OperationOutput => ({ status: null, data: null, foreignText: false, notice: null, message, ...over });
