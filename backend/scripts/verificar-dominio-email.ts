/**
 * Confere no DNS público se o domínio de e-mail está protegido contra falsificação.
 * Só lê registros TXT públicos; não envia e-mail e não muda nada. Sai com 1 enquanto faltar algo.
 *
 *   npx tsx scripts/verificar-dominio-email.ts --dominio=dz23.com.br --seletor=resend --dmarc-desde=2027-01-10
 */
import { checkEmailDomain } from '../api/src/email/domain-check.js';
import { dnsTxtResolver } from '../api/src/email/sender-policy.js';

function option(name: string): string | undefined {
  return process.argv.find((item) => item.startsWith(`--${name}=`))?.slice(name.length + 3).trim() || undefined;
}

const domain = option('dominio');
const since = option('dmarc-desde');
if (!domain || (since && Number.isNaN(Date.parse(since)))) {
  console.error('Uso: --dominio=empresa.com.br --seletor=nome[,outro] --dmarc-desde=AAAA-MM-DD');
  process.exit(2);
}
const result = await checkEmailDomain({
  domain,
  dkimSelectors: (option('seletor') ?? '').split(',').map((item) => item.trim()).filter(Boolean),
  resolveTxt: dnsTxtResolver,
  ...(since ? { dmarcSince: new Date(since) } : {}),
});
for (const problem of result.problems) console.log(`FALTA  ${problem.code}: ${problem.message}`);
console.log(result.ok ? `APROVADO  ${result.domain}` : `REPROVADO  ${result.domain}`);
process.exitCode = result.ok ? 0 : 1;
