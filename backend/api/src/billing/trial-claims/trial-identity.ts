import { createHmac } from 'node:crypto';

import { isValidCnpj, normalizeCnpj } from '../../../../shared/src/cnpj.js';
import { isValidCpf } from '../../../../shared/src/person-document.js';

const GMAIL = new Set(['gmail.com', 'googlemail.com']);

/**
 * A mesma caixa de correio escrita de outro jeito é a mesma pessoa. Maiúsculas, "+qualquer-coisa" e, no Gmail,
 * os pontos não mudam a caixa. Serve SÓ para comparar: o e-mail da conta e os envios usam o que a pessoa digitou.
 */
export function canonicalTrialEmail(value: string): string {
  const email = value.normalize('NFKC').trim().toLowerCase();
  const at = email.lastIndexOf('@');
  if (at < 1) return email;
  const host = email.slice(at + 1).replace(/\.$/u, '');
  const domain = GMAIL.has(host) ? 'gmail.com' : host;
  const plain = email.slice(0, at).split('+')[0] || email.slice(0, at);
  return `${domain === 'gmail.com' ? plain.replace(/\./gu, '') : plain}@${domain}`;
}

/** CNPJ inteiro (a filial tem o seu) ou CPF, só com dígito verificador certo; undefined = documento inválido. */
export function canonicalTrialDocument(value: string): string | undefined {
  const digits = value.replace(/\D/gu, '');
  if (/^[\d.\-\s]+$/u.test(value) && digits.length === 11) return isValidCpf(digits) ? `cpf:${digits}` : undefined;
  return isValidCnpj(value) ? `cnpj:${normalizeCnpj(value)}` : undefined;
}

/**
 * LGPD: só o HMAC vai para o banco. Com a chave do servidor, quem copiar a tabela não descobre e-mail nem CPF por tentativa
 * (um SHA simples de CPF se quebra em minutos). O tipo entra no cálculo: um HMAC nunca vale por outro.
 */
export class TrialHasher {
  constructor(private readonly key: string) {
    if (key.length < 32) throw new Error('BILLING_TRIAL_HMAC_KEY_TOO_SHORT');
  }

  email(value: string): string { return this.mac('email', canonicalTrialEmail(value)); }
  document(canonical: string): string { return this.mac('documento', canonical); }
  code(claimId: string, code: string): string { return this.mac(`codigo:${claimId}`, code); }

  private mac(kind: string, value: string): string {
    return createHmac('sha256', this.key).update(`dz23:teste-gratis:v1:${kind}\0${value}`).digest('hex');
  }
}
