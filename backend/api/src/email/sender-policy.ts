import { resolveTxt as nodeResolveTxt } from 'node:dns/promises';

import { checkEmailDomain } from './domain-check.js';

import type { TxtResolver } from './domain-check.js';

/** Domínio de onde o próprio DZ23 envia, enquanto a dona não confirmar outro em EMAIL_SENDER_DOMAIN. */
export const DEFAULT_SENDER_DOMAIN = 'dz23.com.br';
const DEFAULT_SENDER = `DZ23 <no-reply@${DEFAULT_SENDER_DOMAIN}>`;
const ADDRESS = /^[A-Za-z0-9._%+-]{1,64}@((?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63})$/u;

export function emailDomain(address: string): string | undefined {
  return ADDRESS.exec(address.trim())?.[1]?.toLowerCase();
}

/**
 * Remetente dos e-mails do próprio DZ23 (primeiro acesso, senha, código do teste). undefined = não enviar:
 * mais de um endereço, quebra de linha ou domínio diferente do verificado. Um SMTP_FROM trocado não vira e-mail em nome de outro.
 */
export function platformSender(config: { get(key: 'SMTP_FROM' | 'EMAIL_SENDER_DOMAIN'): string | undefined }): string | undefined {
  const value = config.get('SMTP_FROM') ?? DEFAULT_SENDER;
  // eslint-disable-next-line no-control-regex -- o objetivo é justamente recusar caracteres de controle
  if (/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value)) return undefined;
  const parts = /^(?:"?([^"<>@,;]*)"?\s*<([^<>\s]+)>|([^<>\s]+))$/u.exec(value.trim());
  const address = parts?.[2] ?? parts?.[3];
  const allowed = (config.get('EMAIL_SENDER_DOMAIN') ?? DEFAULT_SENDER_DOMAIN).trim().toLowerCase();
  if (!address || emailDomain(address) !== allowed) return undefined;
  const name = parts?.[1]?.trim();
  return name ? `${name} <${address}>` : address;
}

const MISSING = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN']);

export const dnsTxtResolver: TxtResolver = async (name) => {
  try {
    return (await nodeResolveTxt(name)).map((chunks) => chunks.join(''));
  } catch (error) {
    if (MISSING.has(String((error as { code?: unknown }).code))) return [];
    throw error;
  }
};

/**
 * O servidor SMTP só prova quem é a conta que entrou nele. Remetente do mesmo domínio da conta: provado. Outro domínio (ou conta
 * sem e-mail, como "apikey"): só se o DNS do domínio tiver SPF e DMARC que não sejam frouxos. O DKIM fica fora daqui porque o
 * seletor é do provedor da empresa e o DZ23 não o conhece.
 */
export async function smtpSenderAllowed(input: { username: string; fromEmail: string; resolveTxt?: TxtResolver | undefined }): Promise<boolean> {
  const domain = emailDomain(input.fromEmail);
  if (!domain) return false;
  if (emailDomain(input.username) === domain) return true;
  const { problems } = await checkEmailDomain({ domain, dkimSelectors: [], resolveTxt: input.resolveTxt ?? dnsTxtResolver, dmarcSince: new Date() });
  return problems.every((problem) => problem.code === 'DKIM_MISSING' || problem.code === 'DMARC_NO_REPORTS');
}
