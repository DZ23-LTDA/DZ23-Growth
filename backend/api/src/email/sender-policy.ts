import { createHash } from 'node:crypto';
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

type SenderScope = { tenantId: string; companyId: string };

/**
 * Registro TXT que prova que o domínio é DESTA empresa do DZ23: só quem manda no DNS do domínio consegue criar. O valor não é
 * segredo; ele muda por empresa, então o registro de uma não serve para outra.
 */
export function senderProofRecord(input: SenderScope & { domain: string }): { name: string; value: string } {
  const domain = input.domain.toLowerCase();
  const proof = createHash('sha256').update(['dz23:remetente:v1', input.tenantId, input.companyId, domain].join('\0')).digest('hex');
  return { name: `_dz23.${domain}`, value: `dz23-verificacao=${proof}` };
}

/**
 * Remetente do mesmo domínio da conta SMTP: aceito. Outro domínio (ou conta sem e-mail, como "apikey"): só com o registro que
 * prova que ele é desta empresa e com SPF e DMARC que não sejam frouxos. O DKIM fica fora daqui porque o seletor é do provedor da
 * empresa e o DZ23 não o conhece. Quem usa um servidor SMTP próprio escolhe o nome da conta: contra isso valem o SPF e o DMARC
 * do domínio, conferidos por quem recebe.
 */
export async function smtpSenderAllowed(input: {
  username: string; fromEmail: string; scope?: SenderScope | undefined; resolveTxt?: TxtResolver | undefined;
}): Promise<boolean> {
  const domain = emailDomain(input.fromEmail);
  if (!domain) return false;
  if (emailDomain(input.username) === domain) return true;
  if (!input.scope) return false;
  const resolveTxt = input.resolveTxt ?? dnsTxtResolver;
  const proof = senderProofRecord({ ...input.scope, domain });
  if (!(await resolveTxt(proof.name).catch(() => [])).some((record) => record.trim() === proof.value)) return false;
  const { problems } = await checkEmailDomain({ domain, dkimSelectors: [], resolveTxt, dmarcSince: new Date() });
  return problems.every((problem) => problem.code === 'DKIM_MISSING' || problem.code === 'DMARC_NO_REPORTS');
}
