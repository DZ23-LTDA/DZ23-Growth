/**
 * F7-K4 (REQ-F7-079; adendo da DEC-70, §9): texto escrito por gente de fora não vira ordem. O DZ23 não vê a conversa da pessoa com a IA e não
 * tem como detectar todo ataque; estas travas limitam o estrago.
 *
 *   T5   destinatário só do cadastro, nunca endereço ou telefone solto na entrada
 *   T6   contato criado ou alterado por ESTA conexão nas últimas 24 h: mensagem, cobrança e dinheiro vão para a tela
 *   T7   a conexão leu texto de fora nos últimos 30 min: mensagem a outra pessoa, link, exportação, exclusão e configuração vão para a tela
 *   T8   texto do cadastro na prévia vai entre aspas, sem caractere invisível e cortado
 *   T9   teto de linhas lidas por conexão no dia
 *   T10  a IA nunca passa um endereço para o DZ23 buscar
 *
 * "Texto de fora" na T7 é mensagem, e-mail, arquivo, pedido de loja, nota recebida e extrato. Nome e observação de cadastro levam só a T8;
 * senão quase toda conversa cairia na tela.
 */
import { sql } from 'drizzle-orm';

import { businessDateOf } from '../../../shared/src/business-date.js';
import { checkedTimeZone, companyTimeZoneSql } from '../companies/business-time-zone.js';
import { integerOf, rowsOf } from '../connection-permissions/connection-permissions.repository.js';
import { isRecord } from './json-schema.js';
import { wordsOf } from './preview-text.js';

import type { ConnectionScope } from '../connection-permissions/types.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { RecordRef } from '../database/record-guard.js';
import type { FunctionCard, Recipient } from './types.js';

export { cleanText, quoted } from './preview-text.js';

export type GuardTouchReason = 'contato_alterado' | 'texto_de_fora' | 'pessoa_desconhecida' | 'pedido_igual';
export const GUARD_TOUCH: Readonly<Record<GuardTouchReason, string>> = {
  contato_alterado: 'O contato foi cadastrado ou alterado por esta conexão há menos de 24 horas. Confirme no DZ23.',
  texto_de_fora: 'Esta conexão leu há pouco um texto escrito por gente de fora. Confirme no DZ23.',
  pessoa_desconhecida: 'Não dá para saber daqui quem esta ação alcança. Confirme no DZ23.',
  pedido_igual: 'Já existe um pedido igual ou parecido sem resultado certo. Confira no DZ23 antes de confirmar.',
};

/** Linhas lidas por conexão no dia. */
export const DAY_ROWS = 20_000;

/* ---------------------------------------------------------------- T5, T10 e segredo: a entrada */

const plain = (name: string): string => name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/gu, '');
/** Uma palavra, ou duas vizinhas juntas ('reply' + 'to'). */
const says = (words: readonly string[], known: ReadonlySet<string>): boolean => words.some((word, index) => known.has(word) || known.has(`${word}${words[index + 1] ?? ''}`));
const SECRET = /(?:senha|password|passwd|passphrase|secret|segredo|token|apikey|privatekey|chaveprivada|clientsecret|pfx|pkcs12)$/u;
const LOOSE_CONTACT = /(?:email|emails|mail|phone|phones|telefone|telefones|celular|whatsapp|wanumber|waid|destinatario|destinatarios|recipient|recipients|pixkey|chavepix)$|^(?:to|cc|bcc)$/u;
const SITE = /(?:website|site|homepage|paginaweb)$/u;
const ADDRESS = /^\s*(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|www\.)\S+\s*$/iu;
const SECRET_WORDS: ReadonlySet<string> = new Set(['senha', 'senhas', 'password', 'passwords', 'passwd', 'passphrase', 'secret', 'secrets', 'segredo', 'segredos', 'token', 'cvv', 'cvc', 'pfx', 'pkcs12', 'apikey', 'privatekey', 'chaveprivada', 'chaveapi', 'accesskey', 'credencial', 'credential']);
/** Chave em texto, token assinado, chave do próprio DZ23 e certificado em base64. */
const SECRET_VALUE = /-----BEGIN [A-Z ]*(?:PRIVATE KEY|CERTIFICATE)-----|(?:^|[\s"'=:])(?:eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}|(?:dz23|sk|pk|rk)_[A-Za-z0-9_-]{16,})|^\s*MII[A-Za-z0-9+/\s]{400,}={0,2}\s*$/u;
const CONTACT_WORDS: ReadonlySet<string> = new Set([
  'email', 'emails', 'mail', 'mails', 'phone', 'phones', 'telefone', 'telefones', 'fone', 'celular', 'celulares', 'mobile', 'whats', 'whatsapp', 'wanumber', 'waid', 'recipient', 'recipients', 'destinatario', 'destinatarios',
  'destinataria', 'replyto', 'responderpara', 'cc', 'bcc', 'pixkey', 'chavepix',
]);
/** 'emailSubject' fala do e-mail, e não para onde ele vai: aí só o valor decide. */
const ABOUT: ReadonlySet<string> = new Set(['subject', 'assunto', 'body', 'corpo', 'text', 'texto', 'message', 'mensagem', 'template', 'modelo', 'title', 'titulo', 'name', 'nome']);
const EMAIL = '[^\\s@<>,;"]+@[^\\s@<>,;"]+\\.[^\\s@<>,;"]+';
/** O valor INTEIRO é um contato: um ou mais e-mails, com ou sem nome, ou um telefone. No meio de uma mensagem, é texto. */
const EMAIL_VALUE = new RegExp(`^\\s*(?:[^@<>]{0,120}<${EMAIL}>|${EMAIL}(?:[\\s,;]+${EMAIL})*)\\s*$`, 'u');
const PHONE_VALUE = /^\s*(?:\+\d[\d\s().-]{7,18}\d|\(?\d{2}\)?[\s-]?9?\d{4}[\s-]?\d{4}|55\d{10,11})\s*$/u;
/** Números que têm o mesmo tamanho de um telefone. */
const NOT_PHONE: ReadonlySet<string> = new Set(['document', 'documento', 'cpf', 'cnpj', 'cep', 'ean', 'gtin', 'barcode', 'barras', 'quantity', 'quantidade']);
const ADDRESS_WORDS: ReadonlySet<string> = new Set(['url', 'urls', 'uri', 'link', 'links', 'href', 'host', 'endpoint', 'callback', 'webhook', 'webhooks']);
/** Endereço sem 'http': máquina com caminho, com porta, ou número de rede. */
const BARE_ADDRESS = /^\s*(?:(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\/\S*|(?:[a-z0-9-]+\.)+[a-z]{2,}:\d+|localhost(?::\d+)?(?:\/\S*)?|\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/\S*)?|\[[0-9a-f:.]+\](?::\d+)?(?:\/\S*)?)\s*$/iu;

/** Por que a entrada não serve; `null` = serve. Nunca repete o valor recebido. */
export function inputProblem(card: Pick<FunctionCard, 'recipients' | 'groups'>, input: unknown): string | null {
  const sends = card.recipients !== undefined || card.groups.includes('mensagens');
  const stack: [string, unknown][] = [['', input]];
  while (stack.length > 0) {
    const [name, value] = stack.pop()!;
    if (Array.isArray(value)) { for (const item of value) stack.push([name, item]); continue; }
    if (isRecord(value)) { stack.push(...Object.entries(value)); continue; }
    if (value === undefined || value === null || value === '') continue;
    // Sim ou não, e o código de um cadastro, não carregam segredo, contato nem endereço.
    if (typeof value === 'boolean' || (typeof value === 'string' && UUID.test(value))) continue;
    const field = plain(name);
    const words = wordsOf(name);
    const written = typeof value === 'string' ? value : '';
    if (SECRET.test(field) || says(words, SECRET_WORDS) || SECRET_VALUE.test(written)) return 'Senha, chave e certificado não passam pela IA: digite na tela do DZ23.';
    if (sends) {
      const named = LOOSE_CONTACT.test(field) || (says(words, CONTACT_WORDS) && !words.some((word) => ABOUT.has(word)));
      if (named || EMAIL_VALUE.test(written) || (PHONE_VALUE.test(written) && !words.some((word) => NOT_PHONE.has(word)))) return 'O destinatário vem do cadastro do DZ23. Informe o cadastro, e não o endereço ou o telefone.';
    }
    if (typeof value === 'string' && !SITE.test(field) && (ADDRESS.test(value) || BARE_ADDRESS.test(value) || says(words, ADDRESS_WORDS))) return 'O DZ23 não busca endereços enviados pela IA. Envie o arquivo ou o texto pela tela.';
  }
  return null;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
/** Toda pessoa que recebe tem cadastro. */
export const recipientsHaveRecord = (recipients: readonly Recipient[]): boolean => recipients.every(({ recordId }) => UUID.test(recordId));

/* ---------------------------------------------------------------- T7: o que a conexão leu */

const CONVERSATION = /\/conversations\/:(\w+)/u;
/** A lista de conversas mostra o começo de várias mensagens. Fica à parte: responder a uma delas não pode depender de nunca ter visto a lista. */
const LISTING = / \/api\/(?:whatsapp|inbox\/conversations|inbox\/v2\/conversations)$/u;
const LISTED = 'conversa:00000000-0000-0000-0000-000000000000';
const FOREIGN: readonly RegExp[] = [
  / \/api\/(?:whatsapp|inbox)(?:\/|$)/u, / \/api\/messaging(?:\/|$)/u,
  / \/api\/(?:integrations\/google\/calendar\/events|calendar|appointments)(?:\/:\w+)?$/u,
  / \/api\/fiscal\/v2\/received(?:\/|$)/u, / \/api\/purchases\/xml-entries(?:\/|$)/u,
  / \/api\/(?:documents|storage\/documents|assets|imports|knowledge|sofia\/extractions|marketplaces\/orders|privacy\/subject-requests)(?:\/|$)/u,
  / \/api\/finance\/(?:bank-transactions|bank-accounts\/:\w+\/statements|documents\/:\w+\/attachments|dda|reconciliation)(?:\/|$)/u,
  / \/api\/service-orders\/:\w+\/attachments(?:\/|$)/u,
];

/** De onde veio o texto de fora desta consulta; `null` = ela não traz nenhum. */
export function foreignSource(card: Pick<FunctionCard, 'route' | 'foreignText'>, input: unknown): string | null {
  if (!card.foreignText || !FOREIGN.some((pattern) => pattern.test(card.route))) return null;
  return LISTING.test(card.route) ? LISTED : conversationOf(card.route, input) ?? 'geral';
}

/** O mesmo para a resposta de uma AÇÃO: quando a ficha diz que ela traz texto de fora, vale em qualquer rota. */
export const answerSource = (card: Pick<FunctionCard, 'route' | 'foreignText'>, input: unknown): string | null => (card.foreignText ? conversationOf(card.route, input) ?? 'geral' : null);

function conversationOf(route: string, input: unknown): string | null {
  const name = CONVERSATION.exec(route)?.[1];
  const params = isRecord(input) && isRecord(input.params) ? input.params : {};
  const id = name === undefined ? undefined : params[name];
  return typeof id === 'string' && UUID.test(id) ? `conversa:${id.toLowerCase()}` : null;
}

const OPENS = /\/(?:share|shares|links?|public-link|exports?|download-url|download|send|resend|deliveries|emails)(?:\/|$)/u;
const CHARGES = /\/(?:charges|collections|dunning|payment-batches|payments|pix-mandate|settle)(?:\/|$)/u;

/** Mensagem, cobrança ou dinheiro. */
const reachesSomeone = (card: FunctionCard, recipients: readonly Recipient[]): boolean => card.groups.includes('mensagens') || recipients.length > 0 || CHARGES.test(card.route) || card.groups.includes('financeiro');

/** Os cadastros citados no pedido, no registro lido e nos destinatários. Os que só se alcançam pelo registro (a parcela) vêm de `records`. */
export function peopleIn(card: FunctionCard, input: unknown, before: unknown, recipients: readonly Recipient[]): string[] {
  const found = new Set(recipients.map(({ recordId }) => recordId.toLowerCase()));
  const stack: unknown[] = [input, before];
  while (stack.length > 0) {
    const value = stack.pop();
    if (Array.isArray(value)) stack.push(...value);
    else if (isRecord(value)) for (const [name, item] of Object.entries(value)) {
      if (typeof item === 'string' && UUID.test(item) && /(?:party|customer|supplier|carrier|contact)(?:party)?id$/iu.test(name.replace(/_/gu, ''))) found.add(item.toLowerCase());
      else stack.push(item);
    }
  }
  if (/ \/api\/parties\/:id(?:\/|$)/u.test(card.route) && isRecord(input) && isRecord(input.params) && typeof input.params.id === 'string') found.add(input.params.id.toLowerCase());
  return [...found].slice(0, 200);
}

/** T6 e T7, lidas agora. `null` = pode seguir. */
export async function guardReason(tx: DatabaseTransaction, scope: ConnectionScope & { connectionId: string }, request: { card: FunctionCard; input: unknown; before: unknown; recipients: readonly Recipient[]; /** Os registros conferidos, com o cadastro de cada um. */ records: readonly RecordRef[] }): Promise<GuardTouchReason | null> {
  const { card, input, before, recipients, records } = request;
  if (reachesSomeone(card, recipients)) {
    const people = [...new Set([...records.flatMap(({ table, id }) => (table === 'parties' ? [id.toLowerCase()] : [])), ...peopleIn(card, input, before, recipients)])];
    // Ação que alcança alguém e não diz quem: na dúvida, a pessoa confere.
    if (people.length === 0 && records.length === 0) return 'pessoa_desconhecida';
    // O valor do contato não fica na trilha, só que ele mudou.
    const [changed] = people.length === 0 ? [] : await rowsOf(tx, sql`SELECT 1 AS found FROM public.audit_trail WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND resource = 'parties'
        AND record_id IN (${sql.join(people.map((id) => sql`${id}`), sql`, `)}) AND via_connection_id = ${scope.connectionId}::uuid AND occurred_at > pg_catalog.clock_timestamp() - '24:00:00'::interval
        AND EXISTS (SELECT 1 FROM pg_catalog.jsonb_each(CASE WHEN pg_catalog.jsonb_typeof(changes) = 'object' THEN changes ELSE '{}'::jsonb END) AS field(name, pair)
          WHERE name ~* '(mail|phone|telefone|celular|whats|contact|contato|pix|bank|conta)' AND pair -> 1 NOT IN ('null'::jsonb, '[]'::jsonb, '""'::jsonb, '{}'::jsonb)) LIMIT 1`);
    if (changed) return 'contato_alterado';
  }
  // Responder na mesma conversa continua livre: nem o texto que ela trouxe nem a lista por onde se chega a ela contam.
  const same = conversationOf(card.route, input);
  const sensitive = card.groups.includes('mensagens') || recipients.length > 0 || card.groups.includes('configuracoes') || card.deletes === true || card.route.startsWith('DELETE ') || OPENS.test(card.route);
  if (!sensitive) return null;
  const [read] = await rowsOf(tx, sql`SELECT 1 AS found FROM public.connection_reads WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND connection_id = ${scope.connectionId}::uuid
      AND foreign_text_at > pg_catalog.clock_timestamp() - '00:30:00'::interval AND NOT (${same !== null} AND source IN (${same ?? ''}, ${LISTED})) LIMIT 1`);
  return read ? 'texto_de_fora' : null;
}

/* ---------------------------------------------------------------- T9: quanto a conexão leu */

/** Linhas de uma resposta: os itens das listas, e no mínimo uma. */
export function rowsIn(value: unknown): number {
  let total = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const item = stack.pop();
    if (Array.isArray(item)) { total += item.length; stack.push(...item); } else if (isRecord(item)) stack.push(...Object.values(item));
  }
  return Math.max(1, total);
}

class DayLimit extends Error {}

/**
 * Conta a leitura ANTES de ela sair do servidor. `false` = passou do teto do dia: nada é gravado e nada é entregue. A linha `geral` é a fila
 * da conexão, então duas consultas juntas não passam por cima uma da outra.
 *
 * `delivered`: a resposta é de uma gravação que já aconteceu e vai sair de qualquer jeito. Aí conta até encher o teto, em vez de não contar nada.
 */
export async function recordRead(inScope: <T>(work: (tx: DatabaseTransaction) => Promise<T>) => Promise<T>, ref: ConnectionScope & { connectionId: string }, read: { rows: number; source: string | null; delivered?: true }, limit = DAY_ROWS): Promise<boolean> {
  try {
    await inScope(async (tx) => {
      // O relógio e o fuso vêm no mesmo comando: uma ida ao banco a menos em toda leitura.
      const [clock] = await rowsOf(tx, sql`SELECT pg_catalog.clock_timestamp() AS now, ${companyTimeZoneSql(ref)} AS zone`);
      const day = businessDateOf(new Date(String(clock?.now)), checkedTimeZone(clock?.zone));
      const save = (source: string, rows: number, foreign: boolean) => rowsOf(tx, sql`INSERT INTO public.connection_reads AS kept (tenant_id, company_id, connection_id, business_date, source, rows_read, foreign_text_at)
          VALUES (${ref.tenantId}, ${ref.companyId}, ${ref.connectionId}::uuid, ${day}::date, ${source}, ${rows}::bigint, ${foreign ? sql`pg_catalog.clock_timestamp()` : sql`NULL::timestamptz`})
        ON CONFLICT (tenant_id, company_id, connection_id, business_date, source) DO UPDATE SET rows_read = ${read.delivered ? sql`GREATEST(kept.rows_read, LEAST(kept.rows_read + EXCLUDED.rows_read, ${limit}::bigint))` : sql`kept.rows_read + EXCLUDED.rows_read`},
          foreign_text_at = GREATEST(EXCLUDED.foreign_text_at, kept.foreign_text_at), updated_at = pg_catalog.clock_timestamp() RETURNING rows_read`);
      const [total] = await save('geral', read.delivered ? Math.min(read.rows, limit) : read.rows, read.source === 'geral');
      if (!read.delivered && integerOf(total?.rows_read) > limit) throw new DayLimit();
      if (read.source !== null && read.source !== 'geral') await save(read.source, 0, true);
    });
    return true;
  } catch (error) {
    if (error instanceof DayLimit) return false;
    throw error;
  }
}
