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
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { integerOf, rowsOf } from '../connection-permissions/connection-permissions.repository.js';
import { isRecord } from './json-schema.js';

import type { ConnectionScope } from '../connection-permissions/types.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { FunctionCard, Recipient } from './types.js';

export type GuardTouchReason = 'contato_alterado' | 'texto_de_fora';
export const GUARD_TOUCH: Readonly<Record<GuardTouchReason, string>> = {
  contato_alterado: 'O contato foi cadastrado ou alterado por esta conexão há menos de 24 horas. Confirme no DZ23.',
  texto_de_fora: 'Esta conexão leu há pouco um texto escrito por gente de fora. Confirme no DZ23.',
};

/** Linhas lidas por conexão no dia. */
export const DAY_ROWS = 20_000;

/* ---------------------------------------------------------------- T8: o texto da prévia */

/** Sem caractere invisível nem de controle, numa linha só e cortado. */
export function cleanText(value: unknown, max: number): string {
  const text = String(value ?? '').normalize('NFC').replace(/\s+/gu, ' ').replace(/[\p{C}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u2800]/gu, '').replace(/ {2,}/gu, ' ').trim();
  const letters = [...text];
  return letters.length <= max ? text : `${letters.slice(0, max - 1).join('')}…`;
}

/** Nome vindo do cadastro: entre aspas, para não se passar por resumo nem por recado do sistema. */
export function quoted(value: unknown, max = 80): string {
  return `"${cleanText(value, max).replace(/["“”„‟«»]/gu, "'")}"`;
}

/* ---------------------------------------------------------------- T5, T10 e segredo: a entrada */

const plain = (name: string): string => name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/gu, '');
const SECRET = /(?:senha|password|passwd|passphrase|secret|segredo|token|apikey|privatekey|chaveprivada|clientsecret|pfx|pkcs12)$/u;
const LOOSE_CONTACT = /(?:email|emails|mail|phone|phones|telefone|telefones|celular|whatsapp|wanumber|waid|destinatario|destinatarios|recipient|recipients|pixkey|chavepix)$|^(?:to|cc|bcc)$/u;
const SITE = /(?:website|site|homepage|paginaweb)$/u;
const ADDRESS = /^\s*(?:[a-z][a-z0-9+.-]*:\/\/|\/\/|www\.)\S+\s*$/iu;

/** Por que a entrada não serve; `null` = serve. Nunca repete o valor recebido. */
export function inputProblem(card: Pick<FunctionCard, 'recipients' | 'groups'>, input: unknown): string | null {
  const sends = card.recipients !== undefined || card.groups.includes('mensagens');
  const stack: [string, unknown][] = [['', input]];
  while (stack.length > 0) {
    const [name, value] = stack.pop()!;
    if (Array.isArray(value)) { for (const item of value) stack.push([name, item]); continue; }
    if (isRecord(value)) { stack.push(...Object.entries(value)); continue; }
    if (value === undefined || value === null || value === '') continue;
    const field = plain(name);
    if (SECRET.test(field)) return 'Senha, chave e certificado não passam pela IA: digite na tela do DZ23.';
    if (sends && LOOSE_CONTACT.test(field) && !(typeof value === 'string' && UUID.test(value))) return 'O destinatário vem do cadastro do DZ23. Informe o cadastro, e não o endereço ou o telefone.';
    if (typeof value === 'string' && ADDRESS.test(value) && !SITE.test(field)) return 'O DZ23 não busca endereços enviados pela IA. Envie o arquivo ou o texto pela tela.';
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

/** Os cadastros citados no pedido, no registro lido e nos destinatários. */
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
export async function guardReason(tx: DatabaseTransaction, scope: ConnectionScope & { connectionId: string }, request: { card: FunctionCard; input: unknown; before: unknown; recipients: readonly Recipient[] }): Promise<GuardTouchReason | null> {
  const { card, input, before, recipients } = request;
  if (reachesSomeone(card, recipients)) {
    const people = peopleIn(card, input, before, recipients);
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
 */
export async function recordRead(inScope: <T>(work: (tx: DatabaseTransaction) => Promise<T>) => Promise<T>, ref: ConnectionScope & { connectionId: string }, read: { rows: number; source: string | null }, limit = DAY_ROWS): Promise<boolean> {
  try {
    await inScope(async (tx) => {
      const [clock] = await rowsOf(tx, sql`SELECT pg_catalog.clock_timestamp() AS now`);
      const day = businessDateOf(new Date(String(clock?.now)), await readCompanyTimeZone(tx, ref));
      const save = (source: string, rows: number, foreign: boolean) => rowsOf(tx, sql`INSERT INTO public.connection_reads AS kept (tenant_id, company_id, connection_id, business_date, source, rows_read, foreign_text_at)
          VALUES (${ref.tenantId}, ${ref.companyId}, ${ref.connectionId}::uuid, ${day}::date, ${source}, ${rows}::bigint, ${foreign ? sql`pg_catalog.clock_timestamp()` : sql`NULL::timestamptz`})
        ON CONFLICT (tenant_id, company_id, connection_id, business_date, source) DO UPDATE SET rows_read = kept.rows_read + EXCLUDED.rows_read,
          foreign_text_at = COALESCE(EXCLUDED.foreign_text_at, kept.foreign_text_at), updated_at = pg_catalog.clock_timestamp() RETURNING rows_read`);
      const [total] = await save('geral', read.rows, read.source === 'geral');
      if (integerOf(total?.rows_read) > limit) throw new DayLimit();
      if (read.source !== null && read.source !== 'geral') await save(read.source, 0, true);
    });
    return true;
  } catch (error) {
    if (error instanceof DayLimit) return false;
    throw error;
  }
}