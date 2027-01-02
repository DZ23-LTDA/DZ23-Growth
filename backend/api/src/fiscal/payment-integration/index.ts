/**
 * Estados que obrigam o cartão e o Pix a virem ligados ao emissor da nota (`backend/data/regras-fiscais/pagamento-integrado.json`).
 *
 * Só avisa. O que a nota declara (tpIntegra) sai da cobrança que a maquininha ligada ao DZ23 autorizou (`origins/pos-origin.reader.ts`). O DZ23
 * não sabe a receita de 2024 da empresa: o aviso diz quem está obrigado na data e manda conferir com o contador. Dois avisos: o da nota, na
 * prévia, e o da loja, antes de emitir (`store-notice.ts`).
 */
import rulesFile from '../../../../data/regras-fiscais/pagamento-integrado.json' with { type: 'json' };
import { formatBRL } from '../../../../shared/src/money.js';
import { PAYMENT_TPAG } from '../providers/translation/dz23-document.js';

export interface PaymentIntegrationQuestion {
  uf: string | null;
  model: string;
  crt: string;
  /** Dia da emissão (AAAA-MM-DD), no fuso do estabelecimento. */
  issuedOn: string;
  /** `approvedWithoutAcquirer` = a maquininha ligada aprovou, mas não mandou o CNPJ da credenciadora. `later` = vence depois do dia da nota. */
  payments: ReadonlyArray<{ method: string | undefined; integrated: boolean; approvedWithoutAcquirer?: boolean; later?: boolean }>;
}

const brDate = (date: string) => date.split('-').reverse().join('/');

/** A regra do estado no dia e quem ela já alcança; `null` = o estado não pede, ou a empresa está fora. `crt` nulo = ainda sem perfil fiscal. */
function ruleOn(uf: string | null, crt: string | null, day: string) {
  const rule = rulesFile.regras.find((entry) => entry.uf === uf && entry.validFrom <= day && day < ((entry.validTo as string | null) ?? '9999-12-31'));
  const inForce = (rule?.faixas ?? []).filter((band) => band.desde <= day).map((band) => band.acimaDeCents);
  if (!rule || inForce.length === 0 || (crt !== null && rule.foraDaRegraCrt.includes(crt))) return null;
  const floor = Math.min(...inForce);
  const next = rule.faixas.filter((band) => band.desde > day).sort((a, b) => (a.desde < b.desde ? -1 : 1))[0];
  const who = floor === 0 ? 'toda empresa, menos o MEI' : `quem faturou mais de ${formatBRL(floor)} em ${rule.receitaDoAno}`;
  const later = next ? ` ${next.acimaDeCents === 0 ? 'As demais empresas, menos o MEI, entram' : `Quem faturou mais de ${formatBRL(next.acimaDeCents)} entra`} em ${brDate(next.desde)}.` : '';
  return { rule, demand: `${rule.estado} exige que o cartão e o Pix venham ligados ao sistema.`,
    scope: `A regra vale para ${who}.${later} ${rule.excecoes} Confirme com o seu contador se a sua loja já é obrigada` };
}

const TYPED = 'Há pagamento que foi digitado, sem maquininha nem Pix ligado ao DZ23. Nas próximas vendas, cobre pela maquininha ligada ao caixa; se a sua loja '
  + 'ainda não tem uma, fale com o suporte do DZ23.';
const NO_ACQUIRER = 'A maquininha aprovou o pagamento, mas não informou o CNPJ da credenciadora (a empresa que processa o cartão), e a nota precisa dele. Não cobre '
  + 'de novo: peça ao suporte da maquininha para enviar esse CNPJ nas próximas vendas.';

const TO_CHECK = 'Há pagamento por boleto, vale, cartão da loja, pré-pago ou link. Se ele for eletrônico, também precisa vir ligado ao sistema: confirme com o seu contador.';

/** Pagamento que entra depois da nota: o estado pede um evento, e o DZ23 ainda não o envia. Nunca diz que a loja está regular. */
function laterPayment(rule: (typeof rulesFile.regras)[number], day: string): string {
  const end = rule.pagamentoPosterior.semLigacaoAte;
  return `Quando ele entrar, ${rule.estado} pede que seja informado na nota pelo evento de conciliação financeira (ECONF); no cartão, no Pix e nos demais meios eletrônicos, `
    + `enviado automaticamente pelo sistema ligado ao pagamento. ${day <= end ? `Até ${brDate(end)}, o evento pode ser enviado sem essa ligação.`
      : `A permissão de enviar sem essa ligação acabou em ${brDate(end)}.`} O DZ23 ainda não envia esse evento, então emitir a nota não deixa esse pagamento regular: `
    + 'combine com o seu contador antes de receber.';
}

/** O aviso para a prévia; `null` = o estado não pede, a empresa está fora ou todo pagamento veio integrado. */
export function paymentIntegrationNotice(question: PaymentIntegrationQuestion): string | null {
  const found = ruleOn(question.uf, question.crt, question.issuedOn);
  if (!found?.rule.modelos.includes(question.model)) return null;
  const open = question.payments.filter((payment) => !payment.integrated).map((payment) => {
    const tPag = PAYMENT_TPAG[payment.method ?? '']?.tPag ?? '';
    const approved = payment.approvedWithoutAcquirer === true;
    return { approved, later: !approved && (payment.later === true || payment.method === 'a_combinar'), electronic: found.rule.tPag.includes(tPag),
      toCheck: found.rule.tPagAConferir.includes(tPag), card: payment.method === 'cartao_credito' || payment.method === 'cartao_debito' };
  });
  // O cartão é cobrado na venda, mesmo com a parcela vencendo depois; o resto que vence depois ainda não foi recebido.
  const typed = open.some((payment) => payment.electronic && !payment.approved && (!payment.later || payment.card));
  const noAcquirer = open.some((payment) => payment.electronic && payment.approved);
  const causes = [
    typed || noAcquirer ? 'A nota sai com pagamento não ligado ao sistema ("não integrado").' : null,
    typed ? TYPED : null,
    noAcquirer ? NO_ACQUIRER : null,
    open.some((payment) => payment.toCheck && !payment.later) ? TO_CHECK : null,
    open.some((payment) => payment.later) ? `Há pagamento marcado para depois da nota. ${laterPayment(found.rule, question.issuedOn)}` : null,
  ].filter((cause) => cause !== null);
  return causes.length === 0 ? null : `${found.demand} ${causes.join(' ')} ${found.scope} (${found.rule.source.citacao}).`;
}

/** O aviso para a loja, antes de emitir, com a fonte oficial; `null` = o estado não pede ou a empresa está fora. */
export function storeIntegrationNotice(question: { uf: string | null; crt: string | null; day: string }): { message: string; source: { label: string; url: string } } | null {
  const found = ruleOn(question.uf, question.crt, question.day);
  return found && {
    message: `${found.demand} Pagamento digitado, sem maquininha ou Pix ligado, sai na nota como "não integrado". Atenção à venda que a loja vai receber depois da nota. ${laterPayment(found.rule, question.day)} ${found.scope}.`,
    source: { label: found.rule.source.citacao, url: found.rule.source.url },
  };
}
