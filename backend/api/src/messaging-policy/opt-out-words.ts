/**
 * F7-A3 (decisão 4, REQ-F7-009): a mensagem INTEIRA é um pedido de parar? Maiúscula, acento, espaço, pontuação e emoji em
 * volta não contam; palavra no meio de frase ("vou sair às 18h") e pergunta ("sair?") não são pedido. "STOP" entra porque a
 * régua de cobrança já o aceita. "CANCELAR" fica de fora: aqui pode ser o pedido de compra (na resposta à cobrança, continua
 * valendo em `dunning/delivery-receipts.ts`).
 */
export const OPT_OUT_WORDS: ReadonlySet<string> = new Set(['SAIR', 'PARAR', 'PARE', 'DESCADASTRAR', 'STOP']);

const MAX_LENGTH = 200;

export function isOptOutMessage(text: unknown): boolean {
  if (typeof text !== 'string' || text.length > MAX_LENGTH || text.includes('?')) return false;
  const plain = text.normalize('NFKD').replace(/\p{M}/gu, '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  return OPT_OUT_WORDS.has(plain.toUpperCase());
}
