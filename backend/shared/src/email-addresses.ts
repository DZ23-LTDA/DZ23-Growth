/*
 * Os e-mails escritos num campo (cadastro, contato, conversa), sempre do mesmo jeito: todos os que houver, em minúsculas e sem o apelido depois do
 * "+" (ana+loja@x.com é a caixa de ana@x.com). É a mesma regra do banco (dz23_private.email_keys, migração 20261229000640) e as duas passam pela
 * mesma tabela de casos (backend/tests/helpers/casos-de-email.ts).
 */
const EMAIL = /[^\s@,;<>()[\]"'|/\\:]+@[^\s@,;<>()[\]"'|/\\:]+/gu;

export function readEmails(value: unknown): string[] {
  if (typeof value !== 'string' || !value.includes('@')) return [];
  const found = value.normalize('NFKC').toLowerCase().match(EMAIL) ?? [];
  return [...new Set(found.map((email) => email.replace(/\.+$/u, '').replace(/^([^+]+)\+[^@]*@/u, '$1@')).filter((email) => email.length <= 320))].sort();
}
