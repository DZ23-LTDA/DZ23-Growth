import { createHmac } from 'node:crypto';

import { isValidCnpj, normalizeCnpj } from '../../../../shared/src/cnpj.js';
import { isValidCpf } from '../../../../shared/src/person-document.js';
import { isPublicIpAddress } from '../../security/ip-address-policy.js';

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

/** Provedores que qualquer pessoa usa: o domínio não diz nada sobre a empresa e não entra na conta. */
const SHARED_MAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'hotmail.com', 'hotmail.com.br', 'outlook.com', 'outlook.com.br', 'live.com', 'msn.com', 'yahoo.com', 'yahoo.com.br',
  'ymail.com', 'icloud.com', 'me.com', 'mac.com', 'uol.com.br', 'bol.com.br', 'terra.com.br', 'ig.com.br', 'globo.com', 'globomail.com', 'r7.com',
  'oi.com.br', 'zipmail.com.br', 'proton.me', 'protonmail.com', 'pm.me', 'gmx.com', 'gmx.net', 'aol.com', 'zoho.com', 'mail.com', 'tutanota.com',
  'tuta.io', 'fastmail.com', 'yandex.com',
]);
/** Segundo nível público fora do .br (empresa.co.uk, empresa.com.ar). No .br o registro é sempre sob uma categoria. */
const PUBLIC_SECOND_LEVEL = new Set(['com', 'net', 'org', 'co', 'gov', 'edu', 'ac', 'ltd', 'plc', 'nom', 'gob']);

/** Domínio que alguém registrou: subdomínio inventado (x1.empresa.com.br) não vira outro domínio. */
export function registrableDomain(host: string): string {
  const labels = host.trim().toLowerCase().replace(/\.$/u, '').split('.');
  const country = (labels.at(-1) ?? '').length === 2;
  const deep = labels.at(-1) === 'br' || (country && PUBLIC_SECOND_LEVEL.has(labels.at(-2) ?? ''));
  return labels.slice(deep ? -3 : -2).join('.');
}

/** O domínio próprio do e-mail; undefined = provedor comum. */
export function ownMailDomain(email: string): string | undefined {
  const canonical = canonicalTrialEmail(email);
  const domain = registrableDomain(canonical.slice(canonical.lastIndexOf('@') + 1));
  return SHARED_MAIL_DOMAINS.has(domain) ? undefined : domain;
}

/**
 * De onde o pedido veio: o IPv4, ou o bloco /64 do IPv6 (o cliente troca o resto à vontade). Endereço interno não conta: é o
 * proxy sem TRUST_PROXY_HOPS configurado, e contar por ele travaria todo mundo.
 */
export function trialOrigin(ip: string | undefined): string | undefined {
  const address = ip?.replace(/^::ffff:(?=\d+\.)/iu, '').replace(/%.*$/u, '');
  if (!address || !isPublicIpAddress(address)) return undefined;
  if (!address.includes(':')) return address;
  const [head = '', tail] = address.toLowerCase().split('::');
  const start = head.split(':').filter(Boolean);
  const end = (tail ?? '').split(':').filter(Boolean);
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - start.length - end.length);
  const groups = [...start, ...Array.from({ length: zeros }, () => '0'), ...end];
  return `${groups.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16)).join(':')}::/64`;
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
  domain(value: string): string { return this.mac('dominio', value); }
  origin(value: string): string { return this.mac('origem', value); }
  code(claimId: string, code: string): string { return this.mac(`codigo:${claimId}`, code); }

  private mac(kind: string, value: string): string {
    return createHmac('sha256', this.key).update(`dz23:teste-gratis:v1:${kind}\0${value}`).digest('hex');
  }
}
