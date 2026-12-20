// F5-J2 (passo 6) — detector de dado de cartão em texto (logs da pilha, pedidos à maquininha simulada, traço do Playwright).
// Regra do DZ23: nenhum número de cartão, CVV ou trilha passa pelo sistema; só NSU, autorização, bandeira, valor, parcelas e os
// últimos 4 dígitos mascarados. Devolve só o TIPO e a posição do achado, nunca o dado em si (o relatório não pode vazar o que achou).

/**
 * Número de cartão como aparece em texto: 15, 16 ou 19 dígitos seguidos (Amex 15; Visa, Mastercard, Elo 16; alguns 19), ou em grupos
 * de 4 separados por espaço ou hífen (4-4-4-4) e o formato Amex (4-6-5). Começa como as bandeiras (2 a 6: Mastercard 2/5,
 * Amex/Diners 3, Visa 4, Discover/Elo/Hipercard 6). Fica de fora: começar por 0, 1, 7, 8 ou 9 (carimbo de tempo em milissegundos,
 * protocolo de nota), 13 e 14 dígitos (telefone com DDI, CNPJ) e qualquer trecho colado a letra, dígito, hífen ou sublinhado — o que
 * tira os pedaços de UUID e de identificador hexadecimal dos logs (`requestId`).
 */
const CARD_NUMBER = /(?<![0-9A-Za-z_-])(?:[2-6]\d{14}|[2-6]\d{15}|[2-6]\d{18}|[2-6]\d{3}(?:[ -]\d{4}){3}|3\d{3}[ -]\d{6}[ -]\d{5})(?![0-9A-Za-z_-])/gu;
/** Campos que só existem para carregar dado de cartão (o nome já basta: nem vazio deve aparecer). */
const CARD_FIELD = /["'](?:pan|pin|cvv|cvc|cvv2|cardNumber|card_number|numeroCartao|numero_cartao|track|track1|track2|track_1|track_2|trilha1|trilha2|trilha|securityCode|security_code)["']\s*:/giu;
/**
 * F5-J2D (triagem T9 d): o mesmo campo sem aspas, em log de texto ("cvv=123", "card_number: …"). Só os nomes que não aparecem
 * dentro de palavra comum. JUNCAO-O11 (TRIAGEM-J2BE T4): pan, pin e track entram — o lookbehind (nada de letra, dígito, _,
 * aspas ou hífen antes) e o \s*[:=] logo depois já deixam de fora "spin", "pinned", "tracking", "trackId", "panel", "span".
 */
const CARD_FIELD_BARE = /(?<![0-9A-Za-z_"'-])(?:cvv2|cvv|cvc|pan|pin|track|cardNumber|card_number|numeroCartao|numero_cartao|track1|track2|track_1|track_2|trilha1|trilha2|securityCode|security_code)\s*[:=]/giu;

function passesLuhn(digits) {
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    let digit = Number(digits[digits.length - 1 - index]);
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

/** @returns {Array<{ kind: 'numero_de_cartao' | 'campo_de_cartao', index: number }>} */
export function cardDataFindings(text) {
  const findings = [];
  for (const match of String(text).matchAll(CARD_NUMBER)) {
    const digits = match[0].replace(/\D/gu, '');
    if ([15, 16, 19].includes(digits.length) && passesLuhn(digits)) findings.push({ kind: 'numero_de_cartao', index: match.index ?? 0 });
  }
  for (const match of String(text).matchAll(CARD_FIELD)) findings.push({ kind: 'campo_de_cartao', index: match.index ?? 0 });
  for (const match of String(text).matchAll(CARD_FIELD_BARE)) findings.push({ kind: 'campo_de_cartao', index: match.index ?? 0 });
  return findings.sort((a, b) => (a.kind === b.kind ? a.index - b.index : a.kind < b.kind ? 1 : -1));
}
