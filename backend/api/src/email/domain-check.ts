import { createPublicKey } from 'node:crypto';

/** Porta de DNS: TXT de um nome, cada registro já com os pedaços juntos. Nome inexistente = lista vazia; outra falha = erro. */
export type TxtResolver = (name: string) => Promise<readonly string[]>;

export type EmailDomainProblem = { code: string; message: string };
export type EmailDomainCheck = { domain: string; ok: boolean; problems: EmailDomainProblem[] };

export type EmailDomainCheckInput = {
  domain: string;
  /** Seletores DKIM dados pelo provedor de e-mail. */
  dkimSelectors: readonly string[];
  resolveTxt: TxtResolver;
  /** Dia em que o DMARC foi publicado; sem ele, p=none é tratado como vencido. */
  dmarcSince?: Date | undefined;
  now?: Date | undefined;
};

/** Caminho do DMARC: observar por 30 dias, quarentena até o dia 60, depois recusar. */
export const DMARC_NONE_DAYS = 30;
export const DMARC_QUARANTINE_DAYS = 60;

const DAY = 86_400_000;
const SPF_LOOKUP_LIMIT = 10;
const SPF = /^v=spf1(?:\s|$)/iu;
const DMARC = /^v=DMARC1\s*(?:;|$)/iu;

/**
 * O domínio do remetente resiste a quem tenta mandar e-mail em nome dele? Reprova sem SPF, DKIM e DMARC e
 * também quando existem mas não protegem (+all, dois SPF, chave vazia, p=none depois do prazo). DNS fora do ar também reprova.
 */
export async function checkEmailDomain(input: EmailDomainCheckInput): Promise<EmailDomainCheck> {
  const domain = input.domain.trim().toLowerCase().replace(/\.$/u, '');
  const problems: EmailDomainProblem[] = [];
  const add = (code: string, message: string) => { problems.push({ code, message }); };
  try {
    await checkSpf(domain, input.resolveTxt, add);
    await checkDkim(domain, input.dkimSelectors, input.resolveTxt, add);
    await checkDmarc(domain, input, add);
  } catch {
    add('DNS_UNAVAILABLE', 'O DNS não respondeu; sem resposta não dá para aprovar o domínio.');
  }
  return { domain, ok: problems.length === 0, problems };
}

type Add = (code: string, message: string) => void;

async function checkSpf(domain: string, resolveTxt: TxtResolver, add: Add): Promise<void> {
  const records = (await resolveTxt(domain)).map((item) => item.trim()).filter((item) => SPF.test(item));
  if (records.length === 0) return add('SPF_MISSING', `Falta o registro SPF (TXT em ${domain}).`);
  if (records.length > 1) return add('SPF_MULTIPLE', 'Há mais de um registro SPF; o padrão manda ignorar todos. Junte em um só.');
  const terms = spfTerms(records[0]!);
  const all = terms.find((term) => /^[+?~-]?all$/u.test(term));
  if (all === 'all' || all === '+all') add('SPF_PASS_ALL', 'O SPF termina em +all: qualquer servidor do mundo pode enviar pelo domínio.');
  else if (all === '?all') add('SPF_NEUTRAL', 'O SPF termina em ?all, que não recusa ninguém. Use -all.');
  else if (!all && !terms.some((term) => term.startsWith('redirect='))) add('SPF_NO_ALL', 'O SPF não diz o que fazer com os outros servidores. Termine com -all.');

  const lookups = { count: 0 };
  const seen = new Set<string>();
  const walk = async (items: readonly string[], nested: boolean): Promise<void> => {
    if (nested && items.some((term) => term === 'all' || term === '+all')) add('SPF_INCLUDE_PASS_ALL', 'Um domínio incluído no SPF autoriza qualquer servidor (+all).');
    for (const term of items) {
      const mechanism = term.replace(/^[+?~-]/u, '');
      const range = /^ip([46]):[^/]+\/(\d+)$/u.exec(mechanism);
      if (range && Number(range[2]) < (range[1] === '4' ? 16 : 32)) add('SPF_RANGE_TOO_WIDE', `O SPF libera uma faixa grande demais: ${mechanism}.`);
      if (/^ptr(?:[:/]|$)/u.test(mechanism)) add('SPF_PTR', 'O SPF usa ptr, que o padrão manda não usar.');
      if (/^(?:a|mx|ptr|exists|include)(?:[:/]|$)|^redirect=/u.test(mechanism)) lookups.count += 1;
      const next = /^(?:include:|redirect=)(.+)$/u.exec(mechanism)?.[1];
      if (!next || seen.has(next) || lookups.count > SPF_LOOKUP_LIMIT) continue;
      seen.add(next);
      const included = (await resolveTxt(next)).filter((item) => SPF.test(item.trim()));
      if (included.length !== 1) add('SPF_INCLUDE_BROKEN', `O SPF aponta para ${next}, que não tem um SPF válido.`);
      else await walk(spfTerms(included[0]!), true);
    }
  };
  await walk(terms, false);
  if (lookups.count > SPF_LOOKUP_LIMIT) add('SPF_TOO_MANY_LOOKUPS', 'O SPF passa de 10 consultas de DNS; quem recebe trata como inválido.');
}

function spfTerms(record: string): string[] {
  return record.trim().toLowerCase().split(/\s+/u).slice(1);
}

async function checkDkim(domain: string, selectors: readonly string[], resolveTxt: TxtResolver, add: Add): Promise<void> {
  if (selectors.length === 0) return add('DKIM_MISSING', 'Falta o DKIM: informe o seletor que o provedor de e-mail forneceu.');
  for (const selector of selectors) {
    const name = `${selector}._domainkey.${domain}`;
    const records = (await resolveTxt(name)).map(tags).filter((item) => item.has('p'));
    if (records.length !== 1) {
      add('DKIM_MISSING', `Falta o registro DKIM (${name}), ou há mais de um.`);
      continue;
    }
    const key = records[0]!.get('p')!.replace(/\s/gu, '');
    if (!key) add('DKIM_REVOKED', `A chave DKIM de ${selector} está vazia (revogada).`);
    else if ((records[0]!.get('k') ?? 'rsa') === 'rsa' && rsaBits(key) < 1024) add('DKIM_WEAK', `A chave DKIM de ${selector} é inválida ou menor que 1024 bits.`);
    if ((records[0]!.get('t') ?? '').split(':').includes('y')) add('DKIM_TEST_MODE', `O DKIM de ${selector} está em modo de teste (t=y).`);
  }
}

async function checkDmarc(domain: string, input: EmailDomainCheckInput, add: Add): Promise<void> {
  const records = (await input.resolveTxt(`_dmarc.${domain}`)).filter((item) => DMARC.test(item.trim()));
  if (records.length === 0) return add('DMARC_MISSING', `Falta o registro DMARC (TXT em _dmarc.${domain}).`);
  if (records.length > 1) return add('DMARC_MULTIPLE', 'Há mais de um registro DMARC; quem recebe ignora todos.');
  const record = tags(records[0]!);
  const policy = record.get('p')?.toLowerCase();
  const now = input.now ?? new Date();
  const age = input.dmarcSince ? (now.getTime() - input.dmarcSince.getTime()) / DAY : Number.POSITIVE_INFINITY;
  if (!policy || !['none', 'quarantine', 'reject'].includes(policy)) return add('DMARC_INVALID', 'O DMARC não tem uma política p= válida.');
  if (policy === 'none' && age > DMARC_NONE_DAYS) add('DMARC_NONE_TOO_LONG', `O DMARC está em p=none há mais de ${DMARC_NONE_DAYS} dias: só observa, não protege. Passe para p=quarantine.`);
  if (policy === 'quarantine' && age > DMARC_QUARANTINE_DAYS) add('DMARC_QUARANTINE_TOO_LONG', `Passaram ${DMARC_QUARANTINE_DAYS} dias: troque para p=reject.`);
  if (policy !== 'none' && record.get('sp')?.toLowerCase() === 'none') add('DMARC_SUBDOMAIN_OPEN', 'sp=none deixa os subdomínios sem proteção.');
  const percent = record.get('pct');
  if (age > DMARC_QUARANTINE_DAYS && percent !== undefined && percent !== '100') add('DMARC_PARTIAL', 'O pct menor que 100 deixa passar parte dos e-mails falsos.');
  if (!/^mailto:.+@.+/iu.test(record.get('rua') ?? '')) add('DMARC_NO_REPORTS', 'Falta rua=mailto:...: sem os relatórios ninguém vê quem está usando o domínio.');
}

function tags(record: string): Map<string, string> {
  return new Map(record.split(';').flatMap((part) => {
    const at = part.indexOf('=');
    return at < 1 ? [] : [[part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim()] as const];
  }));
}

function rsaBits(base64: string): number {
  try {
    return createPublicKey({ key: Buffer.from(base64, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyDetails?.modulusLength ?? 0;
  } catch {
    return 0;
  }
}
